// tests/round48.test.mjs — 第四十八轮：usageWindow 数值入口口径统一（0.1.48）
// 修掉一个潜伏缺口（探针实证，当前生产调用点已前置定型故不可达，属防御纵深 + 口径漂移）：
//   旧 balance/runsOut 走裸 Number(x)+isFinite → true→1、[5]→5、null/""/[]→0 被洗成合法读数
//   （balance:0 在宿主契约里等于「已用尽」，污染卡片与路由）；
//   旧 used/amount/limit/span 走 Number.isFinite(原值) → 反而拒掉数字字符串 "20"，
//   而同函数 balance:"12" 与 toIso("1760000000") 却接受——同一构造器两套矛盾口径。
// 现在六处共用 numeric.isNumericLike。既有取舍不动：used 负数夹 0、balance 负数保留、
// amount 必须成对、span 坏形状静默忽略、textOnly/aside 分支语义不变。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { usageWindow, QuotaShapeError } from "../src/quota.mjs"
import { isNumericLike } from "../src/numeric.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const BAD = [true, false, [], [5], null, "", "  ", {}, { a: 1 }, "abc", "0x10", "Infinity", "NaN", NaN, Infinity, -Infinity]

test("0.1.48：balance 坏形状一律抛（旧式 true→1 / [5]→5 / null·空串→0 已堵）", () => {
  for (const v of BAD) {
    assert.throws(() => usageWindow({ name: "钱包", balance: v }), QuotaShapeError, `balance=${JSON.stringify(v)}`)
  }
  // 修复前的实测值，留作对照：true→1、[5]→5、null→0、""→0、"  "→0
  assert.equal(isNumericLike(true), false)
  assert.equal(isNumericLike([5]), false)
  assert.equal(isNumericLike(null), false)
  assert.equal(isNumericLike(""), false)
})

test("0.1.48：balance 合法形状与既有取舍不变（数字/数字字符串/负数/0）", () => {
  assert.equal(usageWindow({ name: "b", balance: 12 }).balance, 12)
  assert.equal(usageWindow({ name: "b", balance: "12" }).balance, 12)
  assert.equal(usageWindow({ name: "b", balance: -3 }).balance, -3, "负余额是既有取舍，本轮不动")
  assert.equal(usageWindow({ name: "b", balance: 0 }).balance, 0, "显式 0 仍合法（与坏形状洗成 0 不同）")
  assert.equal(usageWindow({ name: "b", balance: "1e3" }).balance, 1000)
  assert.throws(() => usageWindow({ name: "b", balance: 100, used: 1 }), QuotaShapeError, "钱包型不得同时给 used")
})

test("0.1.48：used/amount/limit 数字字符串现在接受（与 balance 口径对齐）", () => {
  const w = usageWindow({ name: "窗口", used: "20", limit: "100", amount: "20" })
  assert.equal(w.used, 20)
  assert.equal(w.limit, 100)
  assert.equal(w.amount, 20)
  const w2 = usageWindow({ name: "窗口", used: "1e2", limit: "1000" })
  assert.equal(w2.used, 100)
  assert.equal(w2.limit, 1000)
})

test("0.1.48：used/amount/limit 坏形状仍必抛，且 amount 成对约束不变", () => {
  for (const v of BAD) {
    assert.throws(() => usageWindow({ name: "w", used: v, limit: 100 }), QuotaShapeError, `used=${JSON.stringify(v)}`)
    assert.throws(() => usageWindow({ name: "w", used: 1, limit: v }), QuotaShapeError, `limit=${JSON.stringify(v)}`)
    assert.throws(() => usageWindow({ name: "w", used: 1, limit: 100, amount: v }), QuotaShapeError, `amount=${JSON.stringify(v)}`)
  }
  assert.throws(() => usageWindow({ name: "w", used: 1, amount: 5 }), QuotaShapeError, "amount 必须与 limit 成对")
  assert.throws(() => usageWindow({ name: "w" }), QuotaShapeError, "缺 used 仍必抛")
})

test("0.1.48：runsOut 坏形状必抛（旧 true→1 / [5]→5 已堵），数字字符串接受", () => {
  for (const v of BAD) {
    assert.throws(() => usageWindow({ name: "w", used: 1, limit: 100, runsOut: v }), QuotaShapeError, `runsOut=${JSON.stringify(v)}`)
  }
  assert.equal(usageWindow({ name: "w", used: 1, limit: 100, runsOut: "20" }).runsOut, 20)
  assert.equal(usageWindow({ name: "w", used: 1, limit: 100, runsOut: 20 }).runsOut, 20)
})

test("0.1.48：span 同口径且保持「坏形状静默忽略」语义（可选字段不必抛）", () => {
  assert.equal(usageWindow({ name: "w", used: 1, limit: 10, span: "20" }).span, 20)
  assert.equal(usageWindow({ name: "w", used: 1, limit: 10, span: 20.9 }).span, 20)
  for (const v of [true, [5], null, "", "abc", 0, -5]) {
    assert.equal(usageWindow({ name: "w", used: 1, limit: 10, span: v }).span, undefined, `span=${JSON.stringify(v)} 应静默忽略`)
  }
})

test("0.1.48：toIso 数字字符串口径对齐（1e3 不再落 Date.parse 抛错），坏时间串仍抛", () => {
  const w = usageWindow({ name: "w", used: 1, limit: 10, resetsAt: "1e3" })
  assert.equal(typeof w.resetsAt, "string", "数字字符串走数值分支，不再抛")
  assert.match(usageWindow({ name: "w", used: 1, limit: 10, resetsAt: "1760000000" }).resetsAt, /^2025-/)
  assert.equal(usageWindow({ name: "w", used: 1, limit: 10, resetsAt: 1_760_000_000 }).resetsAt,
    usageWindow({ name: "w", used: 1, limit: 10, resetsAt: "1760000000" }).resetsAt, "数字与字符串同口径")
  for (const bad of [1e30, NaN, Infinity, 0, -5]) {
    assert.equal(usageWindow({ name: "w", used: 1, limit: 10, resetsAt: bad }).resetsAt, undefined, "巨数/NaN/0/负数仍降级缺省")
  }
  assert.throws(() => usageWindow({ name: "w", used: 1, resetsAt: "not-a-time" }), QuotaShapeError)
})

test("0.1.48：既有取舍与分支语义不回归（used 负数夹 0、textOnly/aside 不变）", () => {
  assert.equal(usageWindow({ name: "w", used: -5, limit: 10 }).used, 0, "负 used 仍夹到 0")
  assert.equal(usageWindow({ name: "w", used: "-5", limit: 10 }).used, 0, "字符串负 used 同口径夹 0")
  const t = usageWindow({ name: "提示", textOnly: true, display: 12345 })
  assert.equal(t.textOnly, true)
  assert.equal(t.display, "12345")
  assert.throws(() => usageWindow({ name: "提示", textOnly: true, used: 1 }), QuotaShapeError)
  const a = usageWindow({ name: "邀请", used: 0, aside: true, display: "https://x/invite" })
  assert.equal(a.aside, true)
  assert.equal(a.used, undefined, "aside 分支仍不带 used")
})

test("0.1.48：源码层——数值入口不得再留旧式裸 Number/Number.isFinite(原值) 写法", () => {
  const code = readFileSync(join(root, "src/quota.mjs"), "utf8")
    .split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n")
  assert.match(code, /import \{ isNumericLike \} from "\.\/numeric\.mjs"/, "必须导入单一来源判据")
  assert.equal(code.includes("Number.isFinite(used)"), false, "used 旧闸门不得复活")
  assert.equal(code.includes("Number.isFinite(amount)"), false, "amount 旧闸门不得复活")
  assert.equal(code.includes("Number.isFinite(limit)"), false, "limit 旧闸门不得复活")
  assert.equal(code.includes("Number.isFinite(span)"), false, "span 旧闸门不得复活")
  assert.equal(code.includes("const value = Number(balance)"), false, "balance 旧裸强转不得复活")
  assert.equal(code.includes("const ro = Number(runsOut)"), false, "runsOut 旧裸强转不得复活")
  assert.equal(/^\s*if \(\/\^\\d\+\$\/\.test\(text\)\)/m.test(code), false, "toIso 旧整数串判据不得复活")
  // toIso 内部对「已定型数字」的 finite 守卫是合法的，不在清除之列
  assert.match(code, /if \(!Number\.isFinite\(value\) \|\| value <= 0\) return undefined/)
})