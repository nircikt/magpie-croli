// tests/round44.test.mjs — 第四十四轮自检回归（0.1.44）
// 全面自检：numeric.mjs 单一来源闸门此前只覆盖 balance/checkin/invite/guard，
// 仍有四处上游数值字段用裸 Number()，本轮一次全修：
// A oauth expires_in（true→1 秒 TTL → 续期风暴烧掉一次性 refresh_token → 永久掉登录；[3600]→3600）
// B fetchCredits trial 三字段（同函数内 balance 已在 0.1.34 修，trial 未修：true→1、[2]→2 虚假「2/1」）
// C importDesktopKey expires_at/exp（true→1000ms=1970 → 导入即过期；[epoch]→洗成合法过去时刻）
// D rewardOf 里程碑选择器（Number(null/[]/""/false)===0 → 选错档位，实测虚报 9 而真实档只有 3）
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { positiveBounded, isNumericLike } from "../src/numeric.mjs"
import { exchangeOAuthCode, refreshOAuthToken } from "../src/oauth.mjs"
import { fetchCredits, importDesktopKey, BASE } from "../src/croli.mjs"
import { recordDailyConversation } from "../src/croli-account.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (sub, exp) => `eyJhbGciOiJSUzI1NiJ9.${b64u({ sub, exp })}.sig`
let seq = 0
const authOf = () => {
  const uid = `r44-${process.pid}-${Date.now()}-${seq++}`
  return { key: "csk_test", refresh: "rt", expires: Date.now() + 600_000, uid, metadata: { userId: uid, croliAccessToken: jwt(uid, Math.floor(Date.now() / 1000) + 3600) } }
}
const okJson = (o) => async () => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } })
const clerkOk = (expires_in) => okJson({ access_token: jwt("u", 9_999_999_999), refresh_token: "rt2", expires_in })

test("0.1.44：positiveBounded 只放行正数与数字字符串，布尔/数组/空串/超限归 fallback", () => {
  for (const bad of [true, false, [3600], [], "", "  ", null, undefined, {}, "abc", "0x10", "Infinity", 0, -1, NaN, Infinity]) {
    assert.equal(positiveBounded(bad, { max: 315_360_000 }), 0, `${JSON.stringify(bad)} 必须归 0`)
  }
  assert.equal(positiveBounded(3600, { max: 315_360_000 }), 3600)
  assert.equal(positiveBounded("3600", { max: 315_360_000 }), 3600)
  assert.equal(positiveBounded(315_360_001, { max: 315_360_000 }), 0, "超上限归 fallback")
  assert.equal(positiveBounded("7", { max: 10, fallback: -1 }), 7)
  assert.equal(isNumericLike("0"), true)
})

test("0.1.44：Clerk expires_in 坏形状（true/[3600]）两条出口都拒绝 502，不再产出 1 秒 TTL", async () => {
  for (const bad of [true, [3600], "", null, {}, "abc", 0, -5, 315_360_001]) {
    await assert.rejects(
      () => exchangeOAuthCode({ code: "c", redirectUri: "http://127.0.0.1:1/cb", verifier: "v", fetchImpl: clerkOk(bad) }),
      (e) => e.status === 502 && e.code === "upstream_error",
      `exchange expires_in=${JSON.stringify(bad)}`,
    )
    await assert.rejects(
      () => refreshOAuthToken("rt", { fetchImpl: clerkOk(bad) }),
      (e) => e.status === 502 && e.code === "upstream_error",
      `refresh expires_in=${JSON.stringify(bad)}`,
    )
  }
})

test("0.1.44：合法 expires_in（数字与数字字符串）不回归；坏形状续期仍附 rotatedRefresh 止损", async () => {
  for (const good of [3600, "3600"]) {
    assert.equal((await exchangeOAuthCode({ code: "c", redirectUri: "http://127.0.0.1:1/cb", verifier: "v", fetchImpl: clerkOk(good) })).expiresIn, 3600)
    const r = await refreshOAuthToken("rt", { fetchImpl: clerkOk(good) })
    assert.equal(r.expiresIn, 3600)
    assert.equal(r.refreshToken, "rt2")
  }
  await assert.rejects(
    () => refreshOAuthToken("rt-old", { fetchImpl: clerkOk(true) }),
    (e) => e.rotatedRefresh === "rt2",
    "一次性 token 已消耗，必须带上轮换值供磁盘血缘自愈",
  )
})

test("0.1.44：trial 坏形状整个窗口视同不可用（余额保留），不再造出「2/1」虚假读数", async () => {
  const bad = await fetchCredits(authOf(), { fetchImpl: okJson({ balance: 500, trial: { active: true, dailyLimitCredits: true, usedCredits: [2], remainingCredits: "3" } }) })
  assert.equal(bad.balance, 500, "余额窗口必须保留")
  assert.equal(bad.trial, null, "坏 trial 不得产出虚假窗口")
  const bad2 = await fetchCredits(authOf(), { fetchImpl: okJson({ balance: 0, trial: { active: true, dailyLimitCredits: 100, usedCredits: false } }) })
  assert.equal(bad2.trial, null)
  assert.equal(bad2.balance, 0, "0 是合法余额")
})

test("0.1.44：合法 trial 不回归；remaining 坏形状归 0 而非 true→1", async () => {
  const good = await fetchCredits(authOf(), { fetchImpl: okJson({ balance: 500, trial: { active: true, dailyLimitCredits: 100, usedCredits: 20, remainingCredits: 80, nextResetAt: 1_765_000_000 } }) })
  assert.deepEqual({ dailyLimit: good.trial.dailyLimit, used: good.trial.used, remaining: good.trial.remaining }, { dailyLimit: 100, used: 20, remaining: 80 })
  const str = await fetchCredits(authOf(), { fetchImpl: okJson({ balance: 1, trial: { active: true, dailyLimitCredits: "100", usedCredits: "20", remainingCredits: true } }) })
  assert.equal(str.trial.dailyLimit, 100)
  assert.equal(str.trial.used, 20)
  assert.equal(str.trial.remaining, 0, "true 不得洗成 1")
  const off = await fetchCredits(authOf(), { fetchImpl: okJson({ balance: 1, trial: { active: false, dailyLimitCredits: 100, usedCredits: 20 } }) })
  assert.equal(off.trial, null)
})

test("0.1.44：auth.json expires_at 坏形状回落 JWT exp，不再导入即过期（1970）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli44t-"))
  try {
    const exp = Math.floor(Date.now() / 1000) + 3600
    for (const bad of [true, [1_765_000_000], "", null, {}, "abc", -1]) {
      const file = join(dir, `auth-${seq++}.json`)
      await writeFile(file, JSON.stringify({ access_token: jwt("u44", exp), refresh_token: "rt", expires_at: bad }), "utf8")
      const r = await importDesktopKey({ authFile: file, fetchImpl: okJson({ resources: [{ sk: "csk_new", url: BASE, models: ["gpt-6-luna"] }] }), env: { ...process.env, CROLI_AUTH_FILE: file } })
      assert.equal(r.expiresAt, exp * 1000, `expires_at=${JSON.stringify(bad)} 应回落 JWT exp`)
      assert.ok(r.expiresAt > Date.now(), "不得是过去时刻")
    }
    const file = join(dir, "good.json")
    await writeFile(file, JSON.stringify({ access_token: jwt("u44", exp), refresh_token: "rt", expires_at: 1_765_000_000 }), "utf8")
    const r = await importDesktopKey({ authFile: file, fetchImpl: okJson({ resources: [{ sk: "csk_new", url: BASE, models: ["gpt-6-luna"] }] }), env: { ...process.env, CROLI_AUTH_FILE: file } })
    assert.equal(r.expiresAt, 1_765_000_000_000, "合法 epoch 秒不回归")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// 首聊链 mock：首档 index 坏形状 credits 9，真实 index 0 档 credits 3
async function chatCredit(firstIndex) {
  const uid = `r44d-${process.pid}-${Date.now()}-${seq++}`
  const auth = { key: "csk_test", refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid, croliAccessToken: jwt(uid, Math.floor(Date.now() / 1000) + 3600) } }
  let homeCalls = 0
  const milestones = [{ index: firstIndex, credits: 9 }, { index: 0, credits: 3 }]
  const fetchImpl = async (input) => {
    const u = String(typeof input === "string" ? input : input?.url ?? "")
    if (u.endsWith("/ops/home")) {
      homeCalls++
      const status = homeCalls >= 3 ? "claimed" : homeCalls === 2 ? "claimable" : "pending"
      return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", eventKey: "ek", periodKey: "2026-12-12", status, milestones: milestones.map((m) => ({ ...m, status })) }] }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return (await recordDailyConversation(auth, "gpt-6-luna", { fetchImpl })).credit
}

test("0.1.44：里程碑选择器不再把 null/[]/空串/false 当成 index 0（虚报 9 → 正确 3）", async () => {
  for (const bad of [null, [], "", false, {}, [0], "abc"]) {
    assert.equal(await chatCredit(bad), 3, `首档 index=${JSON.stringify(bad)} 不得被选中`)
  }
})

test("0.1.44：数字 0 与数字字符串 \"0\" 仍正确选中（不回归）", async () => {
  assert.equal(await chatCredit(0), 9, "首档就是 index 0 时取它自己的 9")
  assert.equal(await chatCredit("0"), 9, "字符串 \"0\" 同口径")
})