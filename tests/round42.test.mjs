// tests/round42.test.mjs — 第四十二轮自检回归（0.1.42）
// 覆盖：首聊上报取 model 的两处口径漂移。
// ① `JSON.parse(init.body)` 对 Uint8Array/ArrayBuffer 会被 String() 成 "123,34,…" 抛错吞掉
//    → model="" → /ops/events 记成 "unknown"，真实模型名丢失（Buffer 因 toString 是 utf8 侥幸可用）。
// ② 上报的 model 带 `croli/` 前缀，而转发路径已剥成裸 id → 上游记账模型名与实际调用对不上。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { CroliPlusPlugin } from "../index.mjs"
import { BASE } from "../src/context.mjs"

const enc = new TextEncoder()
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwtFor = (uid) => `eyJhbGciOiJSUzI1NiJ9.${b64u({ sub: uid, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`
let seq = 0

// 驱动真实 loader.fetch，同时抓「实际转发的 model」与「/ops/events 上报的 model」
async function drive(label, body, { asRequest = false, path = "/chat/completions", method = "POST" } = {}) {
  const uid = `r42-${label}-${process.pid}-${Date.now()}-${seq++}`
  const auth = { key: "csk_test", refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid, croliAccessToken: jwtFor(uid) } }
  let reported = null
  let forwarded = null
  let homeCalls = 0
  const mock = async (input, init) => {
    const u = typeof input === "string" ? input : input instanceof URL ? String(input) : input?.url ?? ""
    const raw = init?.body
    const text = raw == null ? "" : typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
    if (u.endsWith("/chat/completions")) {
      forwarded = text ? JSON.parse(text)?.model : null
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/ops/home")) {
      homeCalls++
      const status = homeCalls > 1 ? "claimed" : "pending"
      return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", eventKey: "ek", periodKey: "2026-12-12", status, milestones: [{ index: 0, credits: 5, status }] }] }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.endsWith("/ops/events")) {
      reported = JSON.parse(text)?.metadata?.model
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await CroliPlusPlugin({ magpie: { option: (_p, k) => k === "autoCheckin" || k === "includeUsage", cardActions: true } }, { fetch: mock })
  const loader = await plugin.auth.loader(async () => auth)
  const url = `${BASE}${path}`
  const init = { method, headers: { "content-type": "application/json" }, ...(asRequest ? {} : { body }) }
  const input = asRequest ? new Request(url, { method, headers: { "content-type": "application/json" }, body }) : url
  const res = await loader.fetch(input, init)
  await res.arrayBuffer()
  await new Promise((r) => setTimeout(r, 200))
  return { reported, forwarded }
}

const payload = () => ({ model: "croli/gpt-6-luna", stream: true, messages: [{ role: "user", content: "hi" }] })
const json = () => JSON.stringify(payload())
const abOf = () => { const b = enc.encode(json()); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }

test("0.1.42：Uint8Array 请求体的首聊上报不再记成 unknown", async () => {
  const { reported } = await drive("u8", enc.encode(json()))
  assert.equal(reported, "gpt-6-luna", "字节体也要解析出真实模型名")
})

test("0.1.42：ArrayBuffer 请求体同样解析出真实模型名", async () => {
  const { reported } = await drive("ab", abOf())
  assert.equal(reported, "gpt-6-luna")
})

test("0.1.42：Buffer 与字符串请求体不回归", async () => {
  assert.equal((await drive("buffer", Buffer.from(json()))).reported, "gpt-6-luna")
  assert.equal((await drive("string", json())).reported, "gpt-6-luna")
})

test("0.1.42：上报 model 与实际转发 model 完全一致（前缀口径统一）", async () => {
  for (const [label, body] of [["cons-string", json()], ["cons-u8", enc.encode(json())], ["cons-ab", abOf()]]) {
    const { reported, forwarded } = await drive(label, body)
    assert.equal(forwarded, "gpt-6-luna", `${label} 转发须剥前缀`)
    assert.equal(reported, forwarded, `${label} 上报必须与转发同名`)
  }
})

test("0.1.42：Request 对象携带字节体（init.body 缺省）仍取到 model", async () => {
  const { reported } = await drive("req-u8", enc.encode(json()), { asRequest: true })
  assert.equal(reported, "gpt-6-luna")
})

test("0.1.42：非对话路径不合成首聊上报（不回归）", async () => {
  const { reported } = await drive("models", undefined, { path: "/models", method: "GET" })
  assert.equal(reported, null, "GET /models 不得上报首聊")
})