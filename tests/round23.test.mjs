// tests/round23.test.mjs — 第二十三轮自检回归（0.1.23）
// 覆盖：签到对账 positivePoints finite≥0 闸门（Infinity/1e999/NaN 归 0，合法值保留），
// 与全仓 rewardOf/creditsAwarded/nonNeg 同口径；去重对账不回退。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { reconcileCheckin, isPositiveGrant } from "../src/checkin.mjs"

test("0.1.23：extraCredit Infinity/1e999/NaN 归 0（不再 credit:null/+Infinity）", () => {
  for (const extra of [Infinity, "1e999", NaN]) {
    const r = reconcileCheckin({ before: null, after: null, extraCredit: extra })
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 0)
    assert.ok(!String(r.message).includes("Infinity"))
  }
})

test("0.1.23：after 账单 points Infinity/负数 不计入，合法小数向下取整", () => {
  assert.equal(reconcileCheckin({ before: [], after: [{ bill_id: "a", points: Infinity }] }).credit, 0)
  assert.equal(reconcileCheckin({ before: [], after: [{ bill_id: "a", points: -5 }] }).credit, 0)
  const r = reconcileCheckin({ before: [], after: [{ bill_id: "a", points: 2.7 }] })
  assert.equal(r.credit, 2)
  assert.equal(r.outcome, "claimed")
})

test("0.1.23：isPositiveGrant 对 Infinity 判 false", () => {
  assert.equal(isPositiveGrant({ points: Infinity }), false)
  assert.equal(isPositiveGrant({ points: 5 }), true)
})

test("0.1.23：去重对账不回退（前后同账单视为已签到）", () => {
  const r = reconcileCheckin({ before: [{ bill_id: "a", points: 500 }], after: [{ bill_id: "a", points: 500 }] })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 0)
})