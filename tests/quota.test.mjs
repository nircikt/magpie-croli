// tests/quota.test.mjs —— 额度窗口的五类错误写法必须抛，合法写法必须通过
import { test } from "node:test"
import assert from "node:assert/strict"

import { QuotaShapeError, usage, usageWindow } from "../src/quota.mjs"

test("used 必填：缺 used 抛错", () => {
  assert.throws(() => usageWindow({ name: "x" }), QuotaShapeError)
})

test("text-only 必须显式，且不能带 used", () => {
  assert.throws(() => usageWindow({ name: "x", textOnly: true, used: 1 }), QuotaShapeError)
  const win = usageWindow({ name: "x", textOnly: true, display: "hi" })
  assert.equal(win.textOnly, true)
  assert.equal(win.display, "hi")
})

test("aside 跳过 used；aside 与 amount 不冲突（aside 分支早退）", () => {
  const win = usageWindow({ name: "invite", used: 0, aside: true, display: "https://www.croli.net/invite/?code=ABCD" })
  assert.equal(win.aside, true)
  assert.equal(win.used, undefined)
})

test("钱包型不能带 used", () => {
  assert.throws(() => usageWindow({ name: "余额", balance: 100, used: 1 }), QuotaShapeError)
  const win = usageWindow({ name: "余额", balance: 100, unit: "积分" })
  assert.equal(win.balance, 100)
})

test("resetsAt 转 ISO；无法解析抛错", () => {
  const win = usageWindow({ name: "今日", used: 10, amount: 10, limit: 100, unit: "积分", resetsAt: "2026-12-07T00:00:00+08:00" })
  assert.equal(win.resetsAt, "2026-12-06T16:00:00.000Z")
  assert.throws(() => usageWindow({ name: "x", used: 1, resetsAt: "not-a-time" }), QuotaShapeError)
})

test("空窗口列表 + error 走 error 出口", () => {
  const result = usage({ plan: "Croli", windows: [], error: "未登录" })
  assert.equal(result.error, "未登录")
  assert.deepEqual(result.windows, [])
})
