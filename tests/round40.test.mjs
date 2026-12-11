// tests/round40.test.mjs — 第四十轮自检回归（0.1.40）
// 覆盖：SSE 行切分只认 "\n"。WHATWG SSE 规定行结束符为 CRLF / CR / LF 三种。
// ① trackConversation：裸 CR 流切不出完整行 → EOF 整段多帧缓冲当一行 JSON.parse 失败
//    → sawContent 恒 false → 首聊上报静默丢失。
// ② watchSseIdle：裸 CR 下 pending 永远以 "data:" 开头 → dataInProgress  sticky true
//    → keepalive 注释也续期空闲预算 → 半死流永不断开。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { takeSseLines } from "../src/sse-lines.mjs"
import { forwardRequest } from "../src/croli.mjs"
import { CroliPlusPlugin } from "../index.mjs"
import { BASE } from "../src/context.mjs"
import { OPS_HOME_URL } from "../src/croli-account.mjs"

const CHAT = `${BASE}/chat/completions`
const FRAME = 'data: {"choices":[{"delta":{"content":"hi"}}]}'
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const enc = new TextEncoder()
let seq = 0
const acct = (label) => {
  const uid = `r40-${label}-${process.pid}-${Date.now()}-${seq++}`
  return { key: "csk_test", refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid, croliAccessToken: `h.${b64({ sub: uid })}.s` } }
}
const INIT = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "DeepSeek-V4.1-Flash", stream: true }) }

test("0.1.40：takeSseLines 三种行结束符同口径，partial 留在 rest", () => {
  assert.deepEqual(takeSseLines("a\nb\r\nc\rd"), { lines: ["a", "b", "c"], rest: "d" })
  assert.deepEqual(takeSseLines("data: x\r"), { lines: ["data: x"], rest: "" })
  assert.deepEqual(takeSseLines("data: x"), { lines: [], rest: "data: x" })
  // CRLF 跨 chunk：先 "\r" 成行，再 "\n" 成空行（SSE 空行=派发，noteLine 忽略非 data 行）
  const first = takeSseLines("data: x\r")
  const second = takeSseLines(first.rest + "\ndata: y\n")
  assert.deepEqual(first.lines, ["data: x"])
  assert.deepEqual(second.lines, ["", "data: y"])
  assert.deepEqual(takeSseLines(""), { lines: [], rest: "" })
})

async function chatWithEol(label, eol) {
  let opsHome = 0
  const auth = acct(label)
  const fetchImpl = async (u) => {
    if (String(u).startsWith(OPS_HOME_URL)) {
      opsHome++
      return new Response(JSON.stringify({ programs: [] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(`${FRAME}${eol}${eol}data: [DONE]${eol}${eol}`, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await CroliPlusPlugin({ magpie: { option: (_p, k) => k === "autoCheckin" } }, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => auth)
  const res = await loader.fetch(CHAT, INIT)
  await res.arrayBuffer()
  await new Promise((r) => setTimeout(r, 200))
  return opsHome
}

test("0.1.40：裸 CR 流也触发首聊上报（旧式切不出行 → 静默丢失）", async () => {
  assert.equal(await chatWithEol("cr", "\r"), 1)
})

test("0.1.40：LF / CRLF 流不回归", async () => {
  assert.equal(await chatWithEol("lf", "\n"), 1)
  assert.equal(await chatWithEol("crlf", "\r\n"), 1)
})

// 半死流：一条真实 data 帧后只剩 keepalive 注释（裸 CR）
function halfDeadMock() {
  let n = 0
  let stopped = false
  const stream = new ReadableStream({
    async pull(c) {
      if (stopped) return
      if (n === 0) { n++; c.enqueue(enc.encode(`${FRAME}\r`)); return }
      if (n > 8) { c.close(); return }
      n++
      await new Promise((r) => setTimeout(r, 40))
      if (stopped) return
      c.enqueue(enc.encode(": keepalive\r"))
    },
    cancel() { stopped = true },
  })
  return async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("0.1.40：裸 CR 半死流的 keepalive 不再续期空闲预算（按 idleMs 断开并补错误帧）", async () => {
  const res = await forwardRequest(CHAT, INIT, acct("wd-dead"), { fetchImpl: halfDeadMock(), deviceIdentity: null, idleMs: 120 })
  const text = await res.text()
  assert.ok(text.includes("stream_idle_timeout"), `应注入空闲超时错误帧，实得：${text.slice(0, 160)}`)
  assert.ok(text.includes("data: [DONE]"), "错误帧后须补 [DONE]")
})

test("0.1.40：裸 CR 健康流（data 帧持续到达）不被误杀", async () => {
  let n = 0
  let stopped = false
  const stream = new ReadableStream({
    async pull(c) {
      if (stopped) return
      if (n >= 5) { c.enqueue(enc.encode("data: [DONE]\r")); c.close(); return }
      n++
      await new Promise((r) => setTimeout(r, 30))
      if (stopped) return
      c.enqueue(enc.encode(`${FRAME}\r`))
    },
    cancel() { stopped = true },
  })
  const res = await forwardRequest(CHAT, INIT, acct("wd-live"), {
    fetchImpl: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    deviceIdentity: null,
    idleMs: 200,
  })
  const text = await res.text()
  assert.ok(!text.includes("stream_idle_timeout"), `健康流不应被断：${text.slice(0, 160)}`)
  assert.ok(text.includes("[DONE]"))
})