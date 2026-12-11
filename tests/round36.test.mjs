// tests/round36.test.mjs — 第三十六轮自检回归（0.1.36）
// 覆盖：auth.refresh 钩子里 refreshLead 的重复逻辑漂移——旧内联式缺 ttl<=0 守卫，
// 续期耗时超过令牌 TTL 时 (expires-now)/3 为负，Math.max(60_000, 负数) 落到 60s，
// 宿主每 60s 反复续期、每次消耗一枚一次性 refresh_token。现复用 refreshLeadFor（ttl<=0 回 5min）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { CroliPlusPlugin } from "../index.mjs"
import { CLERK_ISSUER, RELAY_SEARCH, BASE } from "../src/context.mjs"

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
// 身份链要求续期会话的 JWT sub 与既有账号 uid 一致，否则被跨账号合并闸拦下。
const jwtFor = (uid) => `eyJhbGciOiJSUzI1NiJ9.${b64({ sub: uid })}.sig`
const tag = (name) => `r36-${name}-${process.pid}-${Date.now()}`

function mkFetch(uid, { expiresIn, relayDelayMs = 0 }) {
  return async (url) => {
    const u = String(url)
    if (u.startsWith(`${CLERK_ISSUER}/oauth/token`)) {
      return new Response(JSON.stringify({ access_token: jwtFor(uid), refresh_token: `rt-new-${uid}`, expires_in: expiresIn }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.startsWith(RELAY_SEARCH)) {
      if (relayDelayMs > 0) await new Promise((r) => setTimeout(r, relayDelayMs))
      return new Response(JSON.stringify({ resources: [{ sk: "csk_new", url: BASE, models: ["DeepSeek-V4.1-Flash"] }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error("unexpected url " + u)
  }
}

const mkAuth = (uid) => ({
  key: "csk_old",
  refresh: `rt-old-${uid}`,
  expires: Date.now() + 1000,
  uid,
  metadata: { userId: uid, croliAccessToken: jwtFor(uid) },
})

test("0.1.36：续期后 ttl<=0 时 refreshLead 用 5min 兜底，不落 60s token churn", async () => {
  const uid = tag("expired")
  const plugin = await CroliPlusPlugin({}, { fetch: mkFetch(uid, { expiresIn: 1, relayDelayMs: 1200 }) })
  const provider = { refreshLead: 123456 }
  const out = await plugin.auth.refresh(mkAuth(uid), provider)
  assert.ok(out, "续期应返回合并后的凭据")
  assert.ok(Number(out.expires) - Date.now() <= 0, "本用例要求续期返回时 TTL 已耗尽")
  assert.equal(provider.refreshLead, 300000, "ttl<=0 必须是 5min 兜底，不能是 60s")
})

test("0.1.36：正常 ttl 的 refreshLead 仍为 ttl/3（不回归）", async () => {
  const uid = tag("normal")
  const plugin = await CroliPlusPlugin({}, { fetch: mkFetch(uid, { expiresIn: 3600 }) })
  const provider = { refreshLead: 0 }
  const out = await plugin.auth.refresh(mkAuth(uid), provider)
  assert.equal(out.key, "csk_new")
  const ttl = Number(out.expires) - Date.now()
  assert.ok(ttl > 0)
  assert.ok(provider.refreshLead > 60_000 && provider.refreshLead <= 40 * 60_000, `refreshLead=${provider.refreshLead} 应在 (60s, 40min]`)
  assert.ok(Math.abs(provider.refreshLead - ttl / 3) < 5000, "应约等于 ttl/3")
})