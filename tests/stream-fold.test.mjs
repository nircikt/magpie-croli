// tests/stream-fold.test.mjs —— stream:true 收到合法 JSON completion 时折叠成 SSE 单帧
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest, vendorErrorOf } from "../src/croli.mjs"

const auth = () => {
  const id = `stream-${Math.random().toString(36).slice(2)}`
  return { key: `csk_${id}_abcdefghijklmnop`, metadata: { kind: "croli-gateway-key", userId: id } }
}
const init = (stream) => ({
  method: "POST",
  body: JSON.stringify({ model: "gpt-5.6-sol", messages: [{ role: "user", content: "hi" }], stream }),
  headers: {},
})
const completion = JSON.stringify({
  id: "chatcmpl-x",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
})

test("stream:true + 上游 200 合法 JSON → SSE 单帧 + [DONE]，无 content-length", async () => {
  const fetchImpl = async () =>
    new Response(completion, {
      status: 200,
      headers: { "content-type": "application/json", "content-length": String(completion.length), "content-encoding": "gzip" },
    })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", init(true), auth(), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  assert.equal(response.headers.get("content-length"), null)
  assert.equal(response.headers.get("content-encoding"), null)
  const text = await response.text()
  const frames = text.trim().split("\n\n").map((f) => f.replace(/^data: /, ""))
  assert.equal(frames.at(-1), "[DONE]")
  // 必须是 chat.completion.chunk + choices[].delta，不能是 chat.completion + message
  const chunks = frames.slice(0, -1).map((f) => JSON.parse(f))
  assert.ok(chunks.every((c) => c.object === "chat.completion.chunk"), "每帧必须是 chunk")
  assert.deepEqual(chunks[0].choices[0].delta, { role: "assistant" })
  assert.ok(chunks.some((c) => c.choices[0]?.delta?.content === "hello"), "content 必须在 delta")
  assert.ok(chunks.every((c) => !c.choices?.[0]?.message), "chunk 里不得出现 message")
  assert.ok(chunks.some((c) => c.choices[0]?.finish_reason === "stop"), "必须有 finish 帧")
})

test("B1: 输入是 Request 对象（body 在 request 里而非 init）也能折叠", async () => {
  const fetchImpl = async () =>
    new Response(completion, { status: 200, headers: { "content-type": "application/json" } })
  const req = new Request("https://ds.croli.net/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-5.6-sol", messages: [], stream: true }),
    headers: { "content-type": "application/json" },
  })
  const response = await forwardRequest(req, undefined, auth(), { fetchImpl, deviceIdentity: null })
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  const text = await response.text()
  assert.ok(text.includes('"delta":{"content":"hello"}'), "content 必须在 delta（读 request.body 而非 init.body）")
  assert.ok(text.trimEnd().endsWith("data: [DONE]"))
})

test("F8: 裸 2xx 业务错误码（201/299）+ message 不被当成功放行", () => {
  assert.ok(vendorErrorOf({ code: 201, message: "error" }), "code:201 应识别为业务错误")
  assert.ok(vendorErrorOf({ error_code: 299, error_msg: "quota exceeded" }), "error_code:299 应识别为错误")
  assert.equal(vendorErrorOf({ code: 200, message: "ok" }), null, "code:200 仍是成功信封")
  assert.equal(vendorErrorOf({ code: "success", message: "done" }), null)
})

test("stream:false + 合法 JSON → 原样 JSON 返回（不折叠）", async () => {  const fetchImpl = async () => new Response(completion, { status: 200, headers: { "content-type": "application/json" } })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", init(false), auth(), { fetchImpl, deviceIdentity: null })
  assert.match(response.headers.get("content-type"), /application\/json/)
  const body = await response.json()
  assert.equal(body.choices[0].message.content, "hello")
})

test("stream:true + 200 JSON 业务错误信封 → 仍然归一为 error（不折叠）", async () => {
  const err = JSON.stringify({ error: { message: "channel exhausted", code: "no_channel" } })
  const fetchImpl = async () => new Response(err, { status: 200, headers: { "content-type": "application/json" } })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", init(true), auth(), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.match(body.error.message, /channel exhausted/)
})

test("stream:true + 200 JSON 额度错误 → 归一 429 + Retry-After", async () => {
  const err = JSON.stringify({ error: { message: "quota exceeded", code: "rate_limit" } })
  const fetchImpl = async () => new Response(err, { status: 200, headers: { "content-type": "application/json" } })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", init(true), auth(), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "60")
  const body = await response.json()
  assert.match(body.error.message, /quota exceeded/)
})
