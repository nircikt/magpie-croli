// src/quota.mjs —— 额度窗口构造器
//
// magpie 用同一个输入画卡片和做智能路由排序：
//   - 没有 used 的窗口会被判成 text-only，路由不计入（这个号在路由里等于不存在）；
//   - aside: true 的窗口路由直接跳过；
//   - 钱包型（balance）不能同时给 used；
//   - resetsAt 必须是 ISO，否则整条窗口被丢掉。
// 写错不会报错，只会让卡片显示「剩余额度未知」。这里把五类写法变成异常。

export class QuotaShapeError extends Error {
  constructor(message) {
    super(message)
    this.name = "QuotaShapeError"
    this.status = 502
    this.code = "invalid_request"
  }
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
  // 带 Z / 偏移的直接用；无 zone 的按当前本地时区解释后转 ISO（避免 miss 8 小时）。
  const parsed = Date.parse(text)
  if (!Number.isFinite(parsed)) throw new QuotaShapeError(`额度窗口时间无法解析：${text}`)
  return new Date(parsed).toISOString()
}

export function usageWindow(input) {
  const { name, used, amount, limit, unit, balance, display, resetsAt, runsOutAt, runsOut, aside, textOnly, span, ...rest } = input ?? {}
  const window = { name: String(name ?? "额度") }

  const hasAmount = Number.isFinite(amount) || Number.isFinite(limit)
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
    const value = Number(balance)
    if (!Number.isFinite(value)) throw new QuotaShapeError(`钱包余额不是数字：${window.name}`)
    window.balance = value
    window.display = display ?? `余额 ${value} ${unit ?? ""}`.trim()
    return { ...window, ...rest }
  }

  if (!Number.isFinite(used)) {
    throw new QuotaShapeError(`窗口缺少 used（要 text-only 必须显式 textOnly: true）：${window.name}`)
  }
  window.used = Math.max(0, Number(used))
  if (hasAmount) {
    window.amount = Number(amount ?? 0)
    window.limit = Number(limit ?? 0)
  }
  if (unit) window.unit = String(unit)
  if (display) window.display = String(display)
  const resetIso = toIso(resetsAt)
  if (resetIso) window.resetsAt = resetIso
  const runsOutIso = toIso(runsOutAt)
  if (runsOutIso) window.runsOutAt = runsOutIso
  if (runsOut !== undefined) window.runsOut = Number(runsOut)
  if (Number.isFinite(span) && span > 0) window.span = Math.trunc(span)
  return { ...window, ...rest }
}

export function usage({ plan, windows, error } = {}) {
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
