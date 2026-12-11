// tests/round43.test.mjs — 第四十三轮自检回归（0.1.43）
// 覆盖：wantsStream 判定是请求体的第三个消费点（前两个已在 0.1.41/0.1.42 修好）。
// 旧式 `JSON.parse(String(body ?? "{}"))` 对字节体给 "123,34,…" → 抛错吞掉 → wantsStream=false，
// 同时跳过两道闸：① 非流式 200 缺 choices 的 502 形状闸（假绿 + 清退避）；
// ② chat.completion → chat.completion.chunk 折叠（AI SDK 读不到 delta → 空回复，P1#3 坑复发）。
// 注意 0.1.41 后字节体统一重编码成 Uint8Array，故 Buffer 入参同样中招。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest } from "../src/croli.mjs"
import { BASE } from "../src/context.mjs"

const CHAT = `${BASE}/chat/completions`
const enc = new TextEncoder()
let seq = 0
const authOf = () => {
  const uid = `r43-${process.pid}-${Date.now()}-${seq++}`
  return { key: "csk_test", refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid } }
}
const payload = (stream = true) => ({ model: "croli/gpt-6-luna", ...(stream ? { stream: true } : {}), messages: [{ role: "user", content: "hi" }] })
const completion = JSON.stringify({ id: "c1", object: "chat.completion", created: 1, model: "gpt-6-luna", choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })
const abOf = (text) => { const b = enc.encode(text); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }

async function call(body, upstreamBody, { ctype = "application/json", status = 200 } = {}) {
  const fetchImpl = async () => new Response(upstreamBody, { status, headers: { "content-type": ctype } })
  const res = await forwardRequest(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body }, authOf(), { fetchImpl, deviceIdentity: null })
  const text = await res.text()
  return { status: res.status, text, ctype: res.headers.get("content-type") ?? "" }
}
const folded = (r) => r.ctype.includes("text/event-stream") && r.text.includes("chat.completion.chunk") && r.text.includes('"content":"hello"') && r.text.includes("data: [DONE]")

test("0.1.43：Uint8Array 流式请求体的 completion 仍折叠成 chunk SSE（不再空回复）", async () => {
  const r = await call(enc.encode(JSON.stringify(payload())), completion)
  assert.equal(r.status, 200)
  assert.ok(folded(r), "必须折叠出 delta.content 与 [DONE]")
})

test("0.1.43：Buffer 与 ArrayBuffer 流式请求体同样折叠", async () => {
  assert.ok(folded(await call(Buffer.from(JSON.stringify(payload())), completion)), "Buffer")
  assert.ok(folded(await call(abOf(JSON.stringify(payload())), completion)), "ArrayBuffer")
})

test("0.1.43：字符串流式请求体不回归", async () => {
  assert.ok(folded(await call(JSON.stringify(payload()), completion)))
})

test("0.1.43：字节体流式请求遇非流式空响应 → 502 形状闸（不再假绿清退避）", async () => {
  const r = await call(enc.encode(JSON.stringify(payload())), "{}")
  assert.equal(r.status, 502, "缺有效 choices 必须 502")
  assert.ok(r.text.includes("choices") || r.text.includes("空响应"), "错误文案要指出形状问题")
})

test("0.1.43：字节体非流式请求不被误折叠（原样 JSON 透传）", async () => {
  const r = await call(enc.encode(JSON.stringify(payload(false))), completion)
  assert.equal(r.status, 200)
  assert.ok(!r.ctype.includes("text/event-stream"), "非流式不得折叠")
  assert.equal(JSON.parse(r.text).object, "chat.completion")
})

test("0.1.43：字节体流式请求的 200 额度信封仍归 429（信封闸不回归）", async () => {
  const r = await call(enc.encode(JSON.stringify(payload())), JSON.stringify({ error: { message: "insufficient credits", code: "quota_exceeded" } }))
  assert.equal(r.status, 429)
})

test("0.1.43：ReadableStream 请求体仍降级不抛（无法同步解析）", async () => {
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(JSON.stringify(payload()))); c.close() } })
  const r = await call(stream, completion)
  assert.equal(r.status, 200, "不得抛裸 TypeError")
})