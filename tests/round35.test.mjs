// tests/round35.test.mjs — 第三十五轮自检回归（0.1.35）
// 覆盖：积分/人数类数值的强转假成功（承接 BUG #371 同类风险面）。
// 旧实现 `Math.floor(Number(x))` / `Number(x)` + finite 检查会把 true→1、[5]→5 强转成
// 合法积分/人数，签到虚报「+1/+9 积分」、邀请虚报「已完成 3 人」。现统一走 numeric.mjs。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { reconcileCheckin, isPositiveGrant } from "../src/checkin.mjs"
import { inviteFallbackOf } from "../src/invite.mjs"
import { checkinToday } from "../src/croli-account.mjs"
import { creditAmount, creditCount, isNumericLike } from "../src/numeric.mjs"

test("0.1.35：numeric 定型——只放行有限数字与十进制数字字符串", () => {
  for (const ok of [0, 7, 3.5, -2, "7", " 12 ", "1e3", "-3.5", ".5"]) assert.equal(isNumericLike(ok), true, `应接受 ${JSON.stringify(ok)}`)
  for (const bad of [true, false, null, undefined, [], [5], ["7"], {}, { v: 1 }, "", "  ", "abc", "0x10", "Infinity", "NaN", Infinity, NaN]) {
    assert.equal(isNumericLike(bad), false, `应拒绝 ${JSON.stringify(bad)}`)
  }
  assert.equal(creditAmount(true), 0)
  assert.equal(creditAmount([3]), 0)
  assert.equal(creditAmount("4"), 4)
  assert.equal(creditAmount(-1), 0)
  assert.equal(creditCount("4.9"), 4)
  assert.equal(creditCount(true), 0)
})

test("0.1.35：签到对账不被布尔/数组 points 虚增", () => {
  assert.equal(reconcileCheckin({ before: [], after: [{ points: true, bill_id: "a" }] }).credit, 0)
  assert.equal(reconcileCheckin({ before: [], after: [{ points: [5], bill_id: "b" }] }).credit, 0)
  assert.equal(isPositiveGrant({ points: true }), false)
  assert.equal(isPositiveGrant({ points: [5] }), false)
  // 合法值不受影响
  assert.equal(reconcileCheckin({ before: [], after: [{ points: "7", bill_id: "c" }] }).credit, 7)
  assert.equal(isPositiveGrant({ points: 7 }), true)
  // extraCredit 强转同样被封
  assert.equal(reconcileCheckin({ before: null, after: null, extraCredit: true }).credit, 0)
  assert.equal(reconcileCheckin({ before: null, after: null, extraCredit: [3] }).credit, 0)
  assert.equal(reconcileCheckin({ before: null, after: null, extraCredit: "5" }).credit, 5)
})

test("0.1.35：邀请统计不被布尔/数组虚增人数与奖励", () => {
  const bad = inviteFallbackOf("ABCD1234", { inviterRewardCredits: true, inviteeRewardCredits: [3] }, { completedCount: [3], totalRewardCredits: true })
  assert.equal(bad.inviterRewardCredits, 0)
  assert.equal(bad.inviteeRewardCredits, 0)
  assert.equal(bad.completedCount, 0)
  assert.equal(bad.totalRewardCredits, 0)
  const ok = inviteFallbackOf("ABCD1234", { inviterRewardCredits: "4" }, { completedCount: 4, totalRewardCredits: 4 })
  assert.equal(ok.inviterRewardCredits, 4)
  assert.equal(ok.completedCount, 4)
  assert.equal(ok.totalRewardCredits, 4)
})

test("0.1.35：checkinToday 拒绝坏形状 creditsAwarded（502），合法数字/数字串照常", async () => {
  const auth = { key: "csk_test", metadata: { userId: "r35-user", croliAccessToken: "eyJhbGciOi.x.y" } }
  const mkFetch = (awarded) => {
    let step = 0
    return async () => {
      step++
      if (step === 1) {
        return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-checkin", id: "t1", status: "claimable" }] }] }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ creditsAwarded: awarded, streak: { current: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
    }
  }
  for (const bad of [true, false, [9], ["9"], {}, null]) {
    await assert.rejects(checkinToday(auth, { fetchImpl: mkFetch(bad) }), (e) => {
      assert.equal(e.status, 502)
      assert.match(e.message, /缺少有效 creditsAwarded/)
      return true
    }, `creditsAwarded=${JSON.stringify(bad)} 应被拒`)
  }
  for (const [value, expected] of [[9, 9], ["9", 9]]) {
    const out = await checkinToday(auth, { fetchImpl: mkFetch(value) })
    assert.equal(out.outcome, "claimed")
    assert.equal(out.credit, expected)
  }
})