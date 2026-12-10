// tests/behavior.test.mjs —— 真实源码行为回归（不是重抄字面量）
// 覆盖 skill §8 B1 要求的：BUG#3 成功项形状、A1 200 业务码归一、401 分层、
// A3 429 命中词、目录 TTL 去重、POST 不重试、只读路径豁免退避。
import { test } from "node:test"
import assert from "node:assert/strict"

import { CroliPlusPlugin } from "../index.mjs"
import { forwardRequest, vendorErrorOf } from "../src/croli.mjs"
import { isLoginBroken } from "../src/http.mjs"
import { staticModels } from "../src/context.mjs"
import { rawCredentialOf } from "../src/credential.mjs"
import { assertGuardAllowed, noteGuardFailure } from "../src/guard.mjs"

const authOf = (id) => ({ key: `csk_b_${id}`, uid: id, metadata: { kind: "croli-gateway-key", userId: id } })
const INIT = { method: "POST", body: JSON.stringify({ model: "gpt-5.6-sol", messages: [], stream: true }), headers: {} }
const URL_CHAT = "https://ds.croli.net/v1/chat/completions"

test("BUG#3：key 优先于 access（续期写 key 后不能仍读旧 access）", () => {
  assert.equal(rawCredentialOf({ key: "csk_new", access: "csk_old" }), "csk_new")
  assert.equal(rawCredentialOf({ access: "csk_old" }), "csk_old")
})

test("A1：200 + JSON 错误信封不得当流透传", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: "upstream channel exhausted", code: "no_channel" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  const res = await forwardRequest(URL_CHAT, INIT, authOf("a1"), { fetchImpl, deviceIdentity: null })
  assert.notEqual(res.status, 200)
  const body = await res.json()
  assert.match(body.error.message, /业务错误/)
})

test("A1：合法成功信封 code:200 / \"success\" 不算错误", () => {
  assert.equal(vendorErrorOf({ code: 200, message: "ok", choices: [] }), null)
  assert.equal(vendorErrorOf({ code: "success", data: {} }), null)
  assert.equal(vendorErrorOf({ choices: [{ message: { content: "hi" } }] }), null)
  assert.ok(vendorErrorOf({ error_code: "TM.000010051", error_msg: "无权" }))
})

test("A1：SSE 响应不读 body，原样透传", async () => {
  const sse = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"
  const fetchImpl = async () =>
    new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest(URL_CHAT, INIT, authOf("sse"), { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), sse)
})

test("401 分层：模型级 401 转 403 不杀账号；真失效才 expired", async () => {
  const modelLevel = async () =>
    new Response(JSON.stringify({ error: { message: "model requires premium token" } }), { status: 401 })
  const r1 = await forwardRequest(URL_CHAT, INIT, authOf("m401"), { fetchImpl: modelLevel, deviceIdentity: null })
  assert.equal(r1.status, 403)

  const realExpired = async () =>
    new Response(JSON.stringify({ error: { message: "Invalid token", code: "invalid_api_key" } }), { status: 401 })
  const r2 = await forwardRequest(URL_CHAT, INIT, authOf("e401"), { fetchImpl: realExpired, deviceIdentity: null })
  assert.equal(r2.status, 401)
  assert.equal(r2.headers.get("x-magpie-sign-in"), "expired")
})

test("isLoginBroken 不用泛化 token 正则误杀模型级错误", () => {
  assert.equal(isLoginBroken(401, { message: "model requires premium token" }), false)
  assert.equal(isLoginBroken(401, { message: "Invalid token", code: "invalid_api_key" }), true)
  assert.equal(isLoginBroken(401, { message: "unauthenticated" }), true)
})

test("A3：429 文案命中网关 creditWords，且透传 Retry-After", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
      status: 429,
      headers: { "retry-after": "7" },
    })
  const res = await forwardRequest(URL_CHAT, INIT, authOf("r429"), { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "7")
  const body = await res.json()
  assert.match(body.error.message, /credit|余额|balance/)
})

test("POST 不重试：一次调用只发一次上游请求", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 })
  }
  await forwardRequest(URL_CHAT, INIT, authOf("noretry"), { fetchImpl, deviceIdentity: null })
  assert.equal(calls, 1)
})

test("只读路径豁免退避：一次抖动不连带停掉额度/目录", () => {
  const auth = authOf("readonly-exempt")
  noteGuardFailure(auth, { status: 503 })
  assert.throws(() => assertGuardAllowed(auth, { kind: "write" }), /冷却/)
  assert.doesNotThrow(() => assertGuardAllowed(auth, { kind: "read" }))
})

test("模型声明：tool_call/toolcall 双写 + output 五类布尔", () => {
  const models = staticModels()
  for (const [id, m] of Object.entries(models)) {
    assert.equal(m.tool_call, true, `${id} 缺 tool_call`)
    assert.equal(m.toolcall, true, `${id} 缺 toolcall`)
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.output[k], "boolean", `${id} output.${k} 非布尔`)
      assert.equal(typeof m.capabilities.input[k], "boolean", `${id} input.${k} 非布尔`)
    }
    assert.ok(m.api?.id, `${id} 缺 api.id`)
    assert.ok(m.limit?.context > 0, `${id} 缺 limit.context`)
  }
})

test("动态目录 TTL：10 分钟内重复问只打一次上游", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  const auth = authOf("catalog-ttl")
  let calls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    return new Response(JSON.stringify({ data: [{ id: "gpt-5.6-sol" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    await plugin.provider.models({}, { auth })
    await plugin.provider.models({}, { auth })
    await plugin.provider.models({}, { auth })
    assert.equal(calls, 1, `目录被打了 ${calls} 次，应为 1`)
  } finally {
    globalThis.fetch = origFetch
  }
})