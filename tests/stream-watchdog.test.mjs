// tests/stream-watchdog.test.mjs —— C4 空闲看门狗 + C3/C5 首字节超时 + 499 取消语义
import { test } from "node:test"
import assert from "node:assert/strict"

import { forwardRequest } from "../src/croli.mjs"

const authOf = (id) => ({ access: `csk_test_key_${id}`, metadata: { kind: "croli-gateway-key", userId: id } })
const INIT = { method: "POST", body: JSON.stringify({ model: "gpt-5.6-sol", messages: [], stream: true }), headers: {} }
const URL0 = "https://ds.croli.net/v1/chat/completions"

// 可控 SSE 上游：push({send,close}, signal) 喂帧；send 对已 cancel 的控制器静默。
function sseFetch(push) {
  return async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        push({
          send: (s) => { try { controller.enqueue(enc.encode(s)) } catch {} },
          close: () => { try { controller.close() } catch {} },
        }, init.signal)
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
}

test("C4：首帧后无 data 帧 → 空闲断流，补错误帧 + [DONE]", async () => {
  const fetchImpl = sseFetch(({ send }) => { send('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n') })
  const res = await forwardRequest(URL0, INIT, authOf("idle"), { fetchImpl, deviceIdentity: null, idleMs: 60 })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /stream_idle_timeout/)
  assert.match(text, /data: \[DONE\]/)
})

test("C4：keepalive 注释不续期——有字节流也照样空闲断流", async () => {
  let timer
  const fetchImpl = sseFetch(({ send }) => {
    send('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
    timer = setInterval(() => send(": ping\n\n"), 10)
  })
  const res = await forwardRequest(URL0, INIT, authOf("keepalive"), { fetchImpl, deviceIdentity: null, idleMs: 80 })
  const text = await res.text()
  clearInterval(timer)
  assert.match(text, /stream_idle_timeout/)
  assert.match(text, /: ping/)
})

test("C4：真实 data 帧续期——持续输出不误断", async () => {
  let timer
  const fetchImpl = sseFetch(({ send, close }) => {
    let n = 0
    timer = setInterval(() => {
      n++
      if (n > 6) { clearInterval(timer); send("data: [DONE]\n\n"); close(); return }
      send(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`)
    }, 20)
  })
  const res = await forwardRequest(URL0, INIT, authOf("renew"), { fetchImpl, deviceIdentity: null, idleMs: 70 })
  const text = await res.text()
  clearInterval(timer)
  assert.doesNotMatch(text, /stream_idle_timeout/)
  assert.match(text, /data: \[DONE\]/)
})

test("宿主流中取消：安静 close，不注入错误帧", async () => {
  const ac = new AbortController()
  let timer
  const fetchImpl = sseFetch(({ send }) => {
    send('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
    timer = setInterval(() => send(": ping\n\n"), 10)
  })
  const res = await forwardRequest(URL0, { ...INIT, signal: ac.signal }, authOf("cancel"), { fetchImpl, deviceIdentity: null, idleMs: 60 })
  const reader = res.body.getReader()
  await reader.read() // 首帧
  ac.abort()
  let text = ""
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    text += new TextDecoder().decode(r.value)
  }
  clearInterval(timer)
  assert.doesNotMatch(text, /stream_idle_timeout/)
})

test("C3/C5：宿主 signal 无超时语义 → headMs 首字节兜底 504", async () => {
  const ac = new AbortController()
  const fetchImpl = (_url, init) => new Promise((_res, rej) => {
    init.signal.addEventListener("abort", () => rej(init.signal.reason ?? new Error("aborted")), { once: true })
  })
  const res = await forwardRequest(URL0, { ...INIT, signal: ac.signal }, authOf("head"), { fetchImpl, deviceIdentity: null, headMs: 40 })
  assert.equal(res.status, 504)
  const body = await res.json()
  assert.equal(body.error.code, "upstream_timeout")
})

test("宿主已取消 → 499 aborted，不是 504", async () => {
  const ac = new AbortController()
  ac.abort()
  const fetchImpl = async (_url, init) => { throw init.signal.reason ?? new Error("aborted") }
  const res = await forwardRequest(URL0, { ...INIT, signal: ac.signal }, authOf("pre"), { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 499)
  const body = await res.json()
  assert.equal(body.error.code, "aborted")
})