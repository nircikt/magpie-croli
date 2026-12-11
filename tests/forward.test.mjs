// tests/forward.test.mjs —— 网关转发：403 封禁可读化、非网关地址拒绝、设备签名缺失降级
import { test } from "node:test"
import assert from "node:assert/strict"

import { forwardRequest } from "../src/croli.mjs"
import { fileOf, writeJson, removeFile } from "../src/store.mjs"
import { fingerprint } from "../src/credential.mjs"
import { accountKeyOf, localDayKey } from "../src/guard.mjs"

const authOf = (id) => ({ access: `csk_test_key_${id}`, metadata: { kind: "croli-gateway-key", userId: id } })
const INIT = { method: "POST", body: JSON.stringify({ model: "gpt-5.6-sol", messages: [] }), headers: {} }

test("403 User has been banned 转成可读中文错误，且保持 403", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "User has been banned (request id: x)" } }), { status: 403 })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", INIT, authOf("ban"), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.match(body.error.message, /封禁/)
  assert.match(body.error.message, /申诉/)
})

test("无设备凭据时降级为不签名请求，而不是本地拒绝", async () => {
  let seen = null
  const fetchImpl = async (_url, init) => {
    seen = init
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", INIT, authOf("no-device"), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 200)
  assert.equal(seen.headers.authorization, "Bearer csk_test_key_no-device")
  assert.equal(seen.headers["x-croli-signature"], undefined)
})

test("拒绝向非 Croli 网关地址转发", async () => {
  const response = await forwardRequest("https://evil.example/v1/chat/completions", INIT, authOf("bad-url"), { fetchImpl: async () => new Response("", { status: 200 }) })
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.match(body.error.message, /非 Croli 网关地址/)
})

test("403 设备签名错误转成模型级错误（不杀账号）", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "missing_signature" } }), { status: 403 })
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", INIT, authOf("bad-sign"), { fetchImpl, deviceIdentity: null })
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.match(body.error.message, /设备签名校验未通过/)
})

test("护栏日预算耗尽 → forwardRequest 保留 429 且零上游请求（不改写 503）", async () => {
  const auth = { key: "csk_test_key_budget", metadata: { kind: "croli-gateway-key", userId: "budget-exhaust" } }
  const file = fileOf("croli-plus-guard", fingerprint(accountKeyOf(auth)))
  writeJson(file, { banned: false, cooldownUntil: 0, backoffMs: 0, dayKey: localDayKey(), dayCount: 500 })
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response("{}", { status: 200 }) }
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", INIT, auth, { fetchImpl, deviceIdentity: null })
  removeFile(file)
  assert.equal(calls, 0, "本地止损不得发出上游请求")
  assert.equal(response.status, 429)
  const body = await response.json()
  assert.match(body.error.message, /预算/)
})