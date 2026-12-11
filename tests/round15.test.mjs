// tests/round15.test.mjs — 第十五轮自检回归（0.1.15）
// 覆盖：402 双记账、200 信封退避翻倍、insufficient 误分类、relay 白名单漂移、
// 空目录成功回放、未知条目 variants、目录去重、SSE 总时长文案、guard 文案、errorText 上限。
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest, vendorErrorOf, exchangeRelayKey, fetchLiveModels, BASE } from "../src/croli.mjs"
import { guardOf, guardState, assertGuardAllowed } from "../src/guard.mjs"
import { liveModelEntry } from "../src/context.mjs"
import { errorText } from "../src/http.mjs"
import { fingerprint } from "../src/credential.mjs"
import { CroliPlusPlugin, _internal } from "../index.mjs"

const enc = new TextEncoder()
const uniq = () => `r15_${Math.random().toString(36).slice(2, 10)}`
const keyAuth = (uid) => ({ type: "api", key: `csk_${uid}`, uid, metadata: { userId: uid } })
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const chatBody = JSON.stringify({ model: "m", messages: [] })
const chatUrl = `${BASE}/chat/completions`
const mkPlugin = (fetchImpl) => CroliPlusPlugin({ magpie: { option: () => undefined, cardActions: false } }, { fetch: fetchImpl })

test("0.1.15：单次 402 只记一次失败（退避 15s，非 30s 双记账）", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "payment required" } }, 402),
  })
  assert.equal(res.status, 429)
  assert.equal(guardState(auth).backoffMs, 15000)
})

test("0.1.15：连续 200 额度信封失败退避翻倍 15s→30s（noteGuardSuccess 不再先清退避）", async () => {
  const auth = keyAuth(uniq())
  const envelope = async () => json({ error: { message: "quota exceeded", code: "quota_exceeded" } })
  await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl: envelope })
  assert.equal(guardState(auth).backoffMs, 15000)
  guardOf(auth).cooldownUntil = 0 // 模拟冷却期已过，保留 backoffMs
  await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl: envelope })
  assert.equal(guardState(auth).backoffMs, 30000)
})

test("0.1.15：健康 200 completion 通过信封/形状闸后才清退避", async () => {
  const auth = keyAuth(uniq())
  await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl: async () => json({ error: { message: "quota exceeded" } }) })
  assert.equal(guardState(auth).backoffMs, 15000)
  guardOf(auth).cooldownUntil = 0
  const completion = { id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl: async () => json(completion) })
  assert.equal(res.status, 200)
  assert.equal(guardState(auth).backoffMs, 0)
})

test("0.1.15：非流式 200 缺 choices 形状闸 502 记 guard 失败", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: JSON.stringify({ model: "m", stream: true, messages: [] }) }, auth, {
    fetchImpl: async () => new Response("", { status: 200, headers: { "content-type": "application/json" } }),
  })
  assert.equal(res.status, 502)
  assert.equal(guardState(auth).backoffMs, 15000)
})

test("0.1.15：insufficient permissions 不误归 429；额度词仍 429", () => {
  assert.equal(vendorErrorOf({ error: { message: "insufficient permissions for this model" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "insufficient_quota" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "credit balance exhausted" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "余额不足，请充值" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "rate_limit_exceeded" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "invalid_token" } })?.status, 401)
})

test("0.1.15：relay 资源只含未知新模型仍可登录（白名单漂移）", async () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyX3IxNSJ9.sig"
  const r = await exchangeRelayKey(jwt, {
    fetchImpl: async () => json({ resources: [{ sk: "csk_r15", url: BASE, models: ["brand-new-model-x"] }] }),
  })
  assert.equal(r.key, "csk_r15")
})

test("0.1.15：未知模型保守条目 variants 为空（与 reasoning:false 一致）", () => {
  const e = liveModelEntry({ id: "unknown-r15" })
  assert.equal(e.capabilities.reasoning, false)
  assert.deepEqual(e.variants, {})
  const known = liveModelEntry({ id: "gpt-6-luna" })
  assert.deepEqual(known, { id: "gpt-6-luna", name: "GPT-6 Luna" })
})

test("0.1.15：live 目录重复 id 去重", async () => {
  const auth = keyAuth(uniq())
  const rows = await fetchLiveModels(auth, { fetchImpl: async () => json({ data: [{ id: "dup-r15" }, { id: "dup-r15" }, { id: "other-r15" }] }) })
  assert.equal(rows.length, 2)
})

test("0.1.15：空目录走 30s 失败负缓存，不当成功回放 10min（O7）", async () => {
  const uid = uniq()
  const auth = keyAuth(uid)
  let hits = 0
  const p = await mkPlugin(async () => { hits += 1; return json({ data: [] }) })
  const ck = `${uid}:${fingerprint(auth.key)}`
  const first = await p.provider.models({}, { auth })
  assert.ok(first[Symbol.for("magpie.fellBack")])
  assert.ok(_internal.catalogFailAt.has(ck), "空目录应写失败负缓存")
  const second = await p.provider.models({}, { auth })
  assert.ok(second[Symbol.for("magpie.fellBack")])
  assert.equal(hits, 1, "30s 负缓存期内不再打上游")
})

test("0.1.15：SSE 总时长上限文案区分于空闲超时", async () => {
  const auth = keyAuth(uniq())
  const stream = new ReadableStream({
    async pull(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')); await new Promise((r) => setTimeout(r, 20)) },
  })
  const res = await forwardRequest(chatUrl, { method: "POST", body: JSON.stringify({ model: "m", stream: true, messages: [] }) }, auth, {
    fetchImpl: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    idleMs: 10_000, totalMs: 150,
  })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let text = ""
  for (;;) { const { done, value } = await reader.read(); if (done) break; text += dec.decode(value, { stream: true }) }
  assert.match(text, /总时长上限/)
  assert.match(text, /\[DONE\]/)
})

test("0.1.15：guard 冷却文案无叠字（冷却中中→冷却中）", () => {
  const auth = keyAuth(uniq())
  guardOf(auth).cooldownUntil = Date.now() + 60_000
  try { assertGuardAllowed(auth); assert.fail("应抛冷却 429") } catch (e) {
    assert.equal(e.status, 429)
    assert.ok(!/冷却中中/.test(e.message), e.message)
    assert.match(e.message, /冷却中/)
  }
})

test("0.1.15：errorText 巨大 error 对象序列化截断（≤400）", () => {
  const huge = { error: { blob: "x".repeat(50_000) } }
  const out = errorText(huge)
  assert.ok(out.length <= 400, `len=${out.length}`)
})