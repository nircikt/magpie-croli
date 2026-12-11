// tests/round29.test.mjs — 第二十九轮自检回归（0.1.29）
// 缺陷修复：refresh-lock.clear() 作废在途后，并发新调用方不得合并进旧代 inflight 拿回被作废凭据。
// 另固化本轮深审小模块的行为契约：单飞合并、较新优先、store 同内容免写、account-name 打码。
process.env.NODE_TEST_CONTEXT ||= "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRefreshLock } from "../src/refresh-lock.mjs"
import { maskPhone, accountLabelOf } from "../src/account-name.mjs"
import { reconcileCheckin } from "../src/checkin.mjs"

test("0.1.29：clear 作废在途后并发新调用方跑自己的 fn，不拿回旧凭据", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveOld
  const oldRun = lock.run("acct", () => new Promise((r) => { resolveOld = r }))
  lock.clear("acct") // 旧在尚未 settle 时作废
  let newCalls = 0
  const newRun = lock.run("acct", async () => { newCalls++; return { refresh: "NEW", expires: Date.now() + 3600_000 } })
  resolveOld({ refresh: "OLD", expires: Date.now() + 3600_000 })
  const [oldV, newV] = await Promise.all([oldRun, newRun])
  assert.equal(newV.refresh, "NEW", "新调用方必须拿新一代凭据")
  assert.equal(newCalls, 1, "新 fn 恰好跑一次")
  assert.equal(oldV.refresh, "OLD", "原在途调用方仍得自己的结果（不受影响）")
})

test("0.1.29：同代并发单飞合并仍生效（一次 fn）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let calls = 0
  let resolveFn
  const gate = new Promise((r) => { resolveFn = r })
  const fn = async () => { calls++; await gate; return { refresh: "X", expires: Date.now() + 3600_000 } }
  const a = lock.run("k", fn)
  const b = lock.run("k", fn)
  resolveFn()
  const [va, vb] = await Promise.all([a, b])
  assert.equal(calls, 1, "同代并发只跑一次 fn")
  assert.equal(va.refresh, "X")
  assert.equal(vb.refresh, "X")
})

test("0.1.29：较新优先——持更新 minExpires 的调用方不陪旧在途回退", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveOld
  const oldRun = lock.run("k", () => new Promise((r) => { resolveOld = r }), { minExpires: 1000 })
  let newCalls = 0
  const newRun = lock.run("k", async () => { newCalls++; return { refresh: "NEW", expires: 5000 } }, { minExpires: 5000 })
  resolveOld({ refresh: "OLD", expires: 2000 }) // 旧在途结果不够新
  const nv = await newRun
  assert.equal(nv.refresh, "NEW")
  assert.equal(newCalls, 1)
  await oldRun
})

test("0.1.29：account-name 手机号打码（13 位 86 剥国家码）与非字符串 name 回退", () => {
  assert.equal(maskPhone("8613812345678"), "138****5678")
  assert.equal(maskPhone("13812345678"), "138****5678")
  assert.equal(maskPhone("123"), "")
  assert.equal(accountLabelOf({ name: 42, nickname: "小明" }), "小明", "非字符串 name 不短路回退链")
  assert.equal(accountLabelOf({ email: "a@b.com" }), "a@b.com")
})

test("0.1.29：checkin 对账——无前快照保守 done、差集只算新增正积分", () => {
  assert.equal(reconcileCheckin({ before: null, after: [] }).outcome, "done")
  const before = [{ bill_id: "a", points: 5 }]
  const after = [{ bill_id: "a", points: 5 }, { bill_id: "b", points: 7 }, { bill_id: "c", points: -3 }]
  const r = reconcileCheckin({ before, after })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 7, "只算新增 bill b 的 7，历史 a 与负数 c 不计")
})