// tests/round24.test.mjs — 第二十四轮自检回归（0.1.24）
// 覆盖：邀请回退记录 inviteFallbackOf 与 writeInviteCache 同形状（buildInviteUrl 单一来源 + nonNeg），
// 消除 g.inviteRecord 缺数值字段/内联拼 URL 的异形；ensureInvite 正常路径形状不回退。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { inviteFallbackOf, writeInviteCache } from "../src/invite.mjs"
import { ensureInvite } from "../src/croli-account.mjs"

const uniq = () => `r24_${Math.random().toString(36).slice(2, 10)}`
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } })

test("0.1.24：inviteFallbackOf 与 writeInviteCache 记录同形状（七字段齐全）", () => {
  const canon = writeInviteCache(uniq(), { code: "ABCD1234", inviterRewardCredits: 50, inviteeRewardCredits: 20, completedCount: 3, totalRewardCredits: 150 })
  const fb = inviteFallbackOf("ABCD1234", { inviterRewardCredits: 50, inviteeRewardCredits: 20 }, { completedCount: 3, totalRewardCredits: 150 })
  assert.deepEqual(Object.keys(fb).sort(), Object.keys(canon).sort())
  assert.equal(fb.completedCount, 3)
  assert.equal(fb.totalRewardCredits, 150)
  assert.equal(fb.url, "https://www.croli.net/invite/?code=ABCD1234")
})

test("0.1.24：inviteFallbackOf 数值 nonNeg 闸门（负数/Infinity/NaN 归 0）", () => {
  const fb = inviteFallbackOf("ABCD1234", { inviterRewardCredits: -5, inviteeRewardCredits: NaN }, { completedCount: Infinity, totalRewardCredits: "1e999" })
  assert.equal(fb.inviterRewardCredits, 0)
  assert.equal(fb.inviteeRewardCredits, 0)
  assert.equal(fb.completedCount, 0)
  assert.equal(fb.totalRewardCredits, 0)
})

test("0.1.24：inviteFallbackOf 坏码不抛、url 降级空串（buildInviteUrl 单一来源）", () => {
  const fb = inviteFallbackOf("!!", {}, {})
  assert.equal(fb.code, "!!")
  assert.equal(fb.url, "")
})

test("0.1.24：ensureInvite 正常路径返回 canonical 形状（七字段齐全）", async () => {
  const uid = uniq()
  const auth = { uid, metadata: { userId: uid, croliAccessToken: "x.y.z" } }
  const fetchImpl = async (url) => String(url).includes("/invite/code")
    ? json({ code: "ABCD1234", inviterRewardCredits: 50, inviteeRewardCredits: 20 })
    : json({ completedCount: 3, totalRewardCredits: 150 })
  const out = await ensureInvite(auth, { fetchImpl })
  for (const k of ["code", "url", "inviterRewardCredits", "inviteeRewardCredits", "completedCount", "totalRewardCredits", "updatedAt"]) {
    assert.ok(k in out, `缺少字段 ${k}`)
  }
  assert.equal(out.completedCount, 3)
})