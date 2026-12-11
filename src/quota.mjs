// src/quota.mjs —— 额度窗口构造器
//
// magpie 用同一个输入画卡片和做智能路由排序：
//   - 没有 used 的窗口会被判成 text-only，路由不计入（这个号在路由里等于不存在）；
//   - aside: true 的窗口路由直接跳过；
//   - 钱包型（balance）不能同时给 used；
//   - resetsAt 必须是 ISO，否则整条窗口被丢掉。
// 写错不会报错，只会让卡片显示「剩余额度未知」。这里把五类写法变成异常。

import { isNumericLike } from "./numeric.mjs"

export class QuotaShapeError extends Error {
  constructor(message) {
    super(message)
    this.name = "QuotaShapeError"
    this.status = 502
    this.code = "invalid_request"
  }
}

// 0.1.48：数值入口统一闸门——与 numeric.mjs 同口径（只放行有限数字与十进制数字字符串），
// 坏形状一律抛 QuotaShapeError。修掉本模块两套并存的口径：
//   旧 balance/runsOut 走裸 `Number(x)` + isFinite，把 true→1、[5]→5、null/""/[]→0 洗成
//   合法读数（balance:0 在宿主契约里等于「已用尽」，会污染卡片与路由）；
//   旧 used/amount/limit/span 走 `Number.isFinite(原值)`，反而拒掉数字字符串 "20"，
//   而同函数的 balance:"12" 与 toIso("1760000000") 却接受——同一构造器两套口径相矛盾。
// 现在六处（balance/used/amount/limit/runsOut/span）共用这一个判据。
function numericOrThrow(value, message) {
  if (!isNumericLike(value)) throw new QuotaShapeError(message)
  return Number(value)
}

function toIso(value) {
  if (value == null || value === "") return undefined
  if (typeof value === "number") {
    // B1/B5：NaN/Infinity/巨数会让 toISOString 抛 RangeError 杀整卡；0/负数视缺省。
    if (!Number.isFinite(value) || value <= 0) return undefined
    const ms = value > 1e12 ? value : value * 1000
    if (ms > 8.64e15) return undefined
    return new Date(ms).toISOString()
  }
  const text = String(value)
  // 0.1.11：字符串 epoch（如 "1760000000"）与数字口径一致，不再形状必抛丢窗口。
  // 0.1.48：改走 isNumericLike——旧 /^\d+$/ 只认纯整数串，"1e3"/"-3.5" 落到 Date.parse
  // 抛错，与本模块数值入口口径不一致；现在同为「十进制数字字符串」判据。
  if (isNumericLike(text)) return toIso(Number(text))
  // 带 Z / 偏移的直接用；无 zone 的按当前本地时区解释后转 ISO（避免 miss 8 小时）。
  // 0.1.11：纯日期串（YYYY-MM-DD）按 ECMA 规范走 UTC 午夜，违背上面「无 zone 按本地」的
  // 意图（+08 区偏差 8h）——补 T00:00:00 让其按本地零点解析。
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00` : text)
  if (!Number.isFinite(parsed)) throw new QuotaShapeError(`额度窗口时间无法解析：${text}`)
  return new Date(parsed).toISOString()
}

export function usageWindow(input) {
  const { name, used, amount, limit, unit, balance, display, resetsAt, runsOutAt, runsOut, aside, textOnly, span, ...rest } = input ?? {}
  const window = { name: String(name ?? "额度") }

  if (textOnly === true) {
    if (used !== undefined || amount !== undefined || limit !== undefined) {
      throw new QuotaShapeError(`text-only 窗口不能带 used/amount/limit：${window.name}`)
    }
    window.textOnly = true
    if (display) window.display = String(display)
    return { ...window, ...rest }
  }

  if (aside === true) {
    window.aside = true
    if (display) window.display = String(display)
    return { ...window, ...rest }
  }

  if (balance !== undefined) {
    if (used !== undefined) throw new QuotaShapeError(`钱包型窗口不能同时给 used：${window.name}`)
    const value = numericOrThrow(balance, `钱包余额不是数字：${window.name}`)
    window.balance = value
    // 0.1.31：与 textOnly/aside/used 三分支同款 String() 归一——旧 `display ?? fallback`
    // 让非字符串 display（数字/对象）原样泄漏进钱包窗口，违反本模块「坏形状必抛/归一」契约，
    // 宿主渲染出 "[object Object]"/裸数字。truthy 判定与其余分支一致（空串/0 走 fallback）。
    window.display = display ? String(display) : `余额 ${value} ${unit ?? ""}`.trim()
    return { ...window, ...rest }
  }

  // 0.1.7：amount/limit 逐项校验——NaN 漏进窗口会变 JSON null，违反「坏形状必抛」契约；
  // amount 必须与 limit 成对（单项 amount 会造出 limit 0 的矛盾窗口）；used+limit 单项合法。
  // 0.1.48：三处改走 numericOrThrow（原 Number.isFinite(原值) 拒数字字符串，与 balance 口径矛盾）。
  if (amount !== undefined) numericOrThrow(amount, `amount 不是有限数字：${window.name}`)
  if (limit !== undefined) numericOrThrow(limit, `limit 不是有限数字：${window.name}`)
  if (amount !== undefined && limit === undefined) throw new QuotaShapeError(`amount 必须与 limit 成对：${window.name}`)
  const usedValue = numericOrThrow(used, `窗口缺少 used（要 text-only 必须显式 textOnly: true）：${window.name}`)
  window.used = Math.max(0, usedValue)
  if (amount !== undefined) window.amount = Number(amount)
  if (limit !== undefined) window.limit = Number(limit)
  if (unit) window.unit = String(unit)
  if (display) window.display = String(display)
  const resetIso = toIso(resetsAt)
  if (resetIso) window.resetsAt = resetIso
  const runsOutIso = toIso(runsOutAt)
  if (runsOutIso) window.runsOutAt = runsOutIso
  if (runsOut !== undefined) {
    window.runsOut = numericOrThrow(runsOut, `runsOut 不是有限数字：${window.name}`)
  }
  // 0.1.48：span 同口径（原 Number.isFinite(原值) 拒数字字符串）；保持「坏形状静默忽略」
  // 的既有语义不变——span 是可选字段，不像 used/balance 那样必抛。
  if (isNumericLike(span) && Number(span) > 0) window.span = Math.trunc(Number(span))
  return { ...window, ...rest }
}

export function usage(input = {}) {
  // 0.1.33：参数默认值只兜 undefined，不兜 null——`usage(null)` 曾在解构处抛裸 TypeError
  // （非 QuotaShapeError），与本模块 usageWindow 的 `input ?? {}` 口径不一致，违反
  // 「导出构造器对任意输入归一或抛有形状错误」的契约。这里与 usageWindow 对齐。
  const { plan, windows, error } = input ?? {}
  const list = Array.isArray(windows) ? windows.filter(Boolean) : []
  if (error) {
    if (list.length > 0) {
      // error 会替代 windows 显示；有窗口时用 text-only 提示，保住已有读数。
      list.push(usageWindow({ name: "提示", textOnly: true, display: String(error) }))
      return { plan: String(plan ?? "croli"), windows: list }
    }
    return { plan: String(plan ?? "croli"), windows: [], error: String(error) }
  }
  if (list.length === 0) {
    return { plan: String(plan ?? "croli"), windows: [], error: "额度暂不可用" }
  }
  return { plan: String(plan ?? "croli"), windows: list }
}
