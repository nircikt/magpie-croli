// tests/round16.test.mjs — 第十六轮自检回归（0.1.16）
// 覆盖：0.1.15 \b 词边界回归（下划线额度词漏判 502）、中文积分/额度词形缺口、
// 子串误命中防护（accreditation/unbalanced/insufficient permissions）、code-only 信封、端到端 429 契约。
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest, vendorErrorOf, BASE } from "../src/croli.mjs"
import { guardState } from "../src/guard.mjs"

const uniq = () => `r16_${Math.random().toString(36).slice(2, 10)}`
const keyAuth = (uid) => ({ type: "api", key: `csk_${uid}`, uid, metadata: { userId: uid } })
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const chatBody = JSON.stringify({ model: "m", messages: [] })
const chatUrl = `${BASE}/chat/completions`

test("0.1.16：下划线连接的额度词归 429（\\b 词边界回归）", () => {
  for (const t of ["quota_exceeded", "exceeded_quota", "credit_exhausted", "balance_exhausted", "credit_balance_exhausted", "quota_exceeded_error", "rate_limit_exceeded"]) {
    assert.equal(vendorErrorOf({ error: { message: t } })?.status, 429, t)
  }
})

test("0.1.16：中文积分/额度词形归 429（croli 用「积分」）", () => {
  for (const t of ["积分不足", "积分耗尽", "积分用尽", "积分已用完", "额度耗尽", "额度用尽", "额度已用尽", "额度不足", "余额不足，请充值"]) {
    assert.equal(vendorErrorOf({ error: { message: t } })?.status, 429, t)
  }
})

test("0.1.16：字母子串不误命中（accreditation/unbalanced），权限错误仍 502", () => {
  assert.equal(vendorErrorOf({ error: { message: "accreditation required" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "unbalanced load" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "insufficient permissions for this model" } })?.status, 502)
})

test("0.1.16：code-only 信封（无 message）同样分类", () => {
  assert.equal(vendorErrorOf({ error: { code: "quota_exceeded" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { code: "invalid_token" } })?.status, 401)
  assert.equal(vendorErrorOf({ error: { code: 200 } }), null)
})

test("0.1.16：会话/封禁分类不受额度词表改动影响", () => {
  assert.equal(vendorErrorOf({ error: { message: "invalid_token" } })?.status, 401)
  assert.equal(vendorErrorOf({ error: { message: "登录已失效，请重新登录" } })?.status, 401)
  assert.equal(vendorErrorOf({ error: { message: "user has been banned" } })?.status, 403)
  assert.equal(vendorErrorOf({ error: { message: "too many requests" } })?.status, 429)
})

test("0.1.16：端到端 200 信封 quota_exceeded → 429 + retry-after + credit 文案 + 退避 15s", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "quota_exceeded", code: "quota_exceeded" } }),
  })
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get("retry-after")) >= 1)
  const body = await res.text()
  assert.match(body, /credit|余额|balance|积分/i)
  assert.equal(guardState(auth).backoffMs, 15000)
})

test("0.1.16：端到端 200 信封「积分不足」→ 429（修复前 502 走指数重试）", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "积分不足，请充值后重试" } }),
  })
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get("retry-after")) >= 1)
})