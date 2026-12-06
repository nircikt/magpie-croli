// tests/checkin.test.mjs —— 签到对账：只有新账单算奖励，前快照缺失保守处理
import { test } from "node:test"
import assert from "node:assert/strict"

import { billKey, reconcileCheckin } from "../src/checkin.mjs"

test("前快照缺失且有一次性奖励：claimed 只报额外奖励", () => {
  const result = reconcileCheckin({ before: null, after: [{ bill_id: "a", points: 500 }], extraCredit: 500 })
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 500)
})

test("前快照缺失且无奖励：done 不把历史账单算进来", () => {
  const result = reconcileCheckin({ before: null, after: [{ bill_id: "old", points: 2000 }] })
  assert.equal(result.outcome, "done")
  assert.equal(result.credit, 0)
})

test("差集只算新增的正积分账单", () => {
  const before = [{ bill_id: "old", points: 500 }]
  const after = [{ bill_id: "old", points: 500 }, { bill_id: "new", points: 300 }, { bill_id: "neg", points: -5 }]
  const result = reconcileCheckin({ before, after })
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 300)
})

test("没有新账单：done", () => {
  const result = reconcileCheckin({ before: [{ bill_id: "a", points: 500 }], after: [{ bill_id: "a", points: 500 }] })
  assert.equal(result.outcome, "done")
})

test("billKey 优先用 bill_id，再退回内容指纹", () => {
  assert.equal(billKey({ bill_id: "x", points: 1 }), "x")
  assert.match(billKey({ created_at: "t", points: 1, event_name: "e" }), /^t:1:e$/)
})
