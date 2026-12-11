// tests/round39.test.mjs — 第三十九轮自检回归（0.1.39）
// 覆盖：auth.refresh 返回的续期结果缺 uid / accountId——登录与导入走 makeAuthResult
// （带 uid + accountId 显示名），refreshAccount 只回 {key,refresh,expires,metadata}。
// 宿主用续期结果覆盖账号记录后显示名与 uid 丢失（GUI 退回哈希名、按 uid 的缓存键漂移）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
// 不触碰真实客户端登录态：指向一个不存在的文件，persistDesktopAuth 直接返回 false。
process.env.CROLI_AUTH_FILE ||= "D:/DSH NEXT/Harness/workspace/default-workspace/magpie-croli-plus/tests/.no-such-auth.json"
import { test } from "node:test"
import assert from "node:assert/strict"
import { CroliPlusPlugin } from "../index.mjs"
import { BASE } from "../src/context.mjs"

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwtFor = (uid) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ sub: uid, exp: Math.floor(Date.now() / 1000) + 3600 })}.s`
const uidFor = (label) => `r39-${label}-${process.pid}-${Date.now()}`

function mockFetch(uid, { expiresIn = 3600, newKey = "csk_new" } = {}) {
  return async (u) => {
    const s = String(u)
    if (s.includes("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: jwtFor(uid), refresh_token: "refresh-new", expires_in: expiresIn }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ resources: [{ sk: newKey, url: BASE, models: ["DeepSeek-V4.1-Flash"] }] }), { status: 200, headers: { "content-type": "application/json" } })
  }
}

async function renew(label, authExtra, opts) {
  const uid = uidFor(label)
  const plugin = await CroliPlusPlugin({ magpie: { option: () => false } }, { fetch: mockFetch(uid, opts) })
  const auth = {
    key: "csk_old", refresh: "refresh-old", expires: Date.now() + 600_000, uid,
    ...authExtra,
    metadata: { kind: "croli-gateway-key", userId: uid, croliAccessToken: jwtFor(uid), ...(authExtra?.metadata ?? {}) },
  }
  const provider = { refreshLead: 0 }
  const out = await plugin.auth.refresh(auth, provider)
  return { out, provider, uid, auth }
}

test("0.1.39：续期结果保留 uid 与 accountId（手机号打码显示名），并轮换网关 Key", async () => {
  const { out, uid, provider } = await renew("phone", { accountId: "138****8000", metadata: { phone: "8613800138000" } })
  assert.ok(out && typeof out === "object")
  assert.equal(out.uid, uid, "续期结果必须带 uid")
  assert.equal(out.accountId, "138****8000", "续期结果必须带账号显示名")
  assert.equal(out.key, "csk_new", "网关 Key 应轮换")
  assert.equal(out.refresh, "refresh-new")
  assert.ok(provider.refreshLead > 0, "refreshLead 仍按 TTL 计算")
})

test("0.1.39：metadata 无显示名来源时沿用既有 accountId，不清空", async () => {
  const { out } = await renew("keep", { accountId: "老昵称" })
  assert.equal(out.accountId, "老昵称")
  assert.ok(out.uid)
})

test("0.1.39：无 accountId 且无显示名来源时给空串（不写 undefined）", async () => {
  const { out } = await renew("empty", {})
  assert.equal(out.accountId, "")
  assert.ok(out.uid)
})

test("0.1.39：refreshLead 口径不回归（正常 TTL≈ttl/3）", async () => {
  const normal = await renew("lead", { accountId: "x" })
  const ttl = normal.out.expires - Date.now()
  assert.ok(Math.abs(normal.provider.refreshLead - ttl / 3) < 2000, `refreshLead 应≈ttl/3，实得 ${normal.provider.refreshLead}`)
})