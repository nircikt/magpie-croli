// tests/round31.test.mjs — 第三十一轮自检回归（0.1.31）
// 覆盖：额度窗口构造器 quota.mjs 钱包（balance）分支 display 归一——旧 `display ?? fallback`
// 让非字符串 display（数字/对象）原样泄漏，与 textOnly/aside/used 三分支的 String() 契约不一致。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { usageWindow } from "../src/quota.mjs"

test("0.1.31：钱包（balance）窗口 display 非字符串归一为字符串", () => {
  const num = usageWindow({ name: "b", balance: 99, display: 12345 })
  assert.equal(num.display, "12345")
  const obj = usageWindow({ name: "b2", balance: 5, display: { toString: () => "OBJ" } })
  assert.equal(obj.display, "OBJ")
})

test("0.1.31：钱包窗口 display 空值走 fallback 余额文案（truthy 判定与其余分支一致）", () => {
  const none = usageWindow({ name: "b", balance: 88, unit: "积分" })
  assert.equal(none.display, "余额 88 积分")
  const empty = usageWindow({ name: "b", balance: 88, display: "" })
  assert.equal(empty.display, "余额 88")
  const zero = usageWindow({ name: "b", balance: 88, display: 0 })
  assert.equal(zero.display, "余额 88")
})

test("0.1.31：四类窗口 display 类型一致（全 string，无原始非字符串泄漏）", () => {
  const display = { v: 1 }
  const windows = [
    usageWindow({ name: "t", textOnly: true, display: "12345" }),
    usageWindow({ name: "a", aside: true, display: 77 }),
    usageWindow({ name: "u", used: 1, limit: 10, display: 77 }),
    usageWindow({ name: "b", balance: 3, display: 77 }),
  ]
  for (const w of windows) {
    assert.equal(typeof w.display, "string", `${w.name} display 应为 string`)
  }
  assert.equal(windows[1].display, "77")
  assert.equal(windows[2].display, "77")
  assert.equal(windows[3].display, "77")
  // 对象 display（无自定义 toString 也归一，不泄漏引用）
  const objW = usageWindow({ name: "b3", balance: 1, display })
  assert.equal(typeof objW.display, "string")
  assert.notEqual(objW.display, display)
})