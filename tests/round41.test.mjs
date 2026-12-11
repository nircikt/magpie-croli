// tests/round41.test.mjs — 第四十一轮自检回归（0.1.41）
// 覆盖：forwardRequest 的 JSON 改写只认 `typeof body === "string"`。宿主把请求体传成
// Uint8Array / Buffer / ArrayBuffer 时，模型前缀不剥（上游只认裸 id → croli/gpt-6-luna 查不到）、
// stream_options.include_usage 也不补（token 用量上报丢失）。签名路径 0.1.14 起就已接受字节体，
// 说明该形状真实存在，两条路径口径必须一致。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest } from "../src/croli.mjs"
import { jsonBodyTextOf, isEmptyByteBody, rewriteJsonBodyPreservingShape } from "../src/request-rewrite.mjs"
import { BASE } from "../src/context.mjs"

const CHAT = `${BASE}/chat/completions`
const enc = new TextEncoder()
let seq = 0
const authOf = (label) => {
  const uid = `r41-${label}-${process.pid}-${Date.now()}-${seq++}`
  return { key: "csk_test", refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid } }
}

// 返回上游实际收到的 body（解码成文本）与原始形状
async function upstream(label, body, extra = {}) {
  let seenRaw = null
  const fetchImpl = async (_u, init) => {
    seenRaw = init?.body ?? null
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const res = await forwardRequest(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body, ...extra }, authOf(label), { fetchImpl, deviceIdentity: null })
  await res.arrayBuffer()
  const text = seenRaw === null ? null : typeof seenRaw === "string" ? seenRaw : Buffer.from(seenRaw).toString("utf8")
  return { text, parsed: text ? JSON.parse(text) : null, seenRaw }
}

const payload = () => ({ model: "croli/gpt-6-luna", stream: true, messages: [{ role: "user", content: "hi" }] })

test("0.1.41：Uint8Array 请求体同样剥前缀并补 include_usage，且仍以字节体出站", async () => {
  const { parsed, seenRaw } = await upstream("u8", enc.encode(JSON.stringify(payload())))
  assert.equal(parsed.model, "gpt-6-luna", "croli/ 前缀必须剥掉")
  assert.equal(parsed.stream_options.include_usage, true)
  assert.ok(seenRaw instanceof Uint8Array, "字节体入参须保持字节体形状（不得改回字符串）")
})

test("0.1.41：Buffer 与 ArrayBuffer 请求体同口径", async () => {
  const buf = await upstream("buffer", Buffer.from(JSON.stringify(payload())))
  assert.equal(buf.parsed.model, "gpt-6-luna")
  assert.equal(buf.parsed.stream_options.include_usage, true)
  const bytes = enc.encode(JSON.stringify(payload()))
  const ab = await upstream("arraybuffer", bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  assert.equal(ab.parsed.model, "gpt-6-luna")
  assert.equal(ab.parsed.stream_options.include_usage, true)
})

test("0.1.41：字符串请求体不回归", async () => {
  const { parsed, seenRaw } = await upstream("string", JSON.stringify(payload()))
  assert.equal(parsed.model, "gpt-6-luna")
  assert.equal(parsed.stream_options.include_usage, true)
  assert.equal(typeof seenRaw, "string")
})

test("0.1.41：字节体里显式 include_usage:false 被尊重（不覆盖宿主意图）", async () => {
  const body = enc.encode(JSON.stringify({ model: "croli/gpt-6-luna", stream: true, stream_options: { include_usage: false } }))
  const { parsed } = await upstream("explicit-false", body)
  assert.equal(parsed.model, "gpt-6-luna", "剥前缀仍要做")
  assert.equal(parsed.stream_options.include_usage, false)
})

test("0.1.41：非 JSON 字节体原样透传（不重编码、不换引用）", () => {
  const bin = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])
  assert.equal(rewriteJsonBodyPreservingShape(bin, [(b) => { b.model = "x"; return true }]), bin, "非 JSON 字节体必须原样返回同一对象")
  const asString = new TextDecoder().decode(bin)
  assert.notEqual(asString.trim().startsWith("{"), true, "前置：这段字节不是 JSON 对象")
  assert.equal(rewriteJsonBodyPreservingShape(new Uint8Array([123, 34, 120, 34, 58, 49, 125]), [(b) => { b.y = 2; return true }]) instanceof Uint8Array, true, "JSON 字节体改写后仍是字节体")
})

test("0.1.41：空字节体归一 undefined（GET/HEAD 不再被 fetch 拒）", async () => {
  let seen = "unset"
  const fetchImpl = async (_u, init) => {
    seen = init?.body
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const res = await forwardRequest(`${BASE}/models`, { method: "GET", body: new Uint8Array(0) }, authOf("empty-get"), { fetchImpl, deviceIdentity: null })
  await res.arrayBuffer()
  assert.equal(seen, undefined, "空 Uint8Array 必须归一 undefined")
  assert.ok(isEmptyByteBody(new Uint8Array(0)))
  assert.ok(isEmptyByteBody(new ArrayBuffer(0)))
  assert.ok(!isEmptyByteBody(enc.encode("{}")))
})

test("0.1.41：jsonBodyTextOf 只吃字符串与字节体，流/表单返回 null", () => {
  assert.equal(jsonBodyTextOf('{"a":1}'), '{"a":1}')
  assert.equal(jsonBodyTextOf(enc.encode("ok")), "ok")
  assert.equal(jsonBodyTextOf(Buffer.from("ok")), "ok")
  assert.equal(jsonBodyTextOf(null), null)
  assert.equal(jsonBodyTextOf(undefined), null)
  const stream = new ReadableStream({ start(c) { c.close() } })
  assert.equal(jsonBodyTextOf(stream), null)
  assert.equal(jsonBodyTextOf(new FormData()), null)
})