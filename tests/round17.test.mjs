// tests/round17.test.mjs — 第十七轮自检回归（0.1.17）
// 覆盖：camelCase 错误码归一、节流词族、billing/arrearage、account_deactivated、子串防护不回退、端到端。
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest, vendorErrorOf, BASE } from "../src/croli.mjs"
import { guardState } from "../src/guard.mjs"

const uniq = () => `r17_${Math.random().toString(36).slice(2, 10)}`
const keyAuth = (uid) => ({ type: "api", key: `csk_${uid}`, uid, metadata: { userId: uid } })
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const chatBody = JSON.stringify({ model: "m", messages: [] })
const chatUrl = `${BASE}/chat/completions`

test("0.1.17：camelCase 额度/限流错误码归 429（大小写边界归一）", () => {
  for (const t of ["QuotaExceeded", "CreditBalanceExhausted", "BalanceExhausted", "TooManyRequests", "Throttling.RateQuota", "BillingHardLimitReached"]) {
    assert.equal(vendorErrorOf({ error: { message: t } })?.status, 429, t)
  }
})

test("0.1.17：节流词族 throttl 归 429", () => {
  for (const t of ["throttling", "RequestThrottled", "throttle", "Requests throttled"]) {
    assert.equal(vendorErrorOf({ error: { message: t } })?.status, 429, t)
  }
})

test("0.1.17：billing/arrearage 归 429（OpenAI billing_hard_limit_reached 等）", () => {
  for (const t of ["billing_hard_limit_reached", "billing_not_active", "Arrearage", "billing hard limit reached"]) {
    assert.equal(vendorErrorOf({ error: { message: t } })?.status, 429, t)
  }
})

test("0.1.17：account_deactivated 归 403（账号级停用，不可重试）", () => {
  assert.equal(vendorErrorOf({ error: { message: "account_deactivated" } })?.status, 403)
  assert.equal(vendorErrorOf({ error: { message: "This account is deactivated" } })?.status, 403)
})

test("0.1.17：子串防护与既有分类不回退", () => {
  assert.equal(vendorErrorOf({ error: { message: "insufficient permissions for this model" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "accreditation required" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "unbalanced load" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "context_length_exceeded" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "quota_exceeded" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "积分不足" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "invalid_token" } })?.status, 401)
})

test("0.1.17：端到端 200 信封 QuotaExceeded → 429 + retry-after + 退避 15s", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "QuotaExceeded", code: "QuotaExceeded" } }),
  })
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get("retry-after")) >= 1)
  assert.equal(guardState(auth).backoffMs, 15000)
})