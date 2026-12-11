// src/numeric.mjs —— 金额 / 计数类数值的严格定型
//
// 为什么需要它：`Number(x)` 会把 null→0、true→1、[5]→5、""→0 隐式强转，之后
// `Number.isFinite` 只看转换结果，查不出输入本就不是数字——于是上游坏形状（布尔 /
// 数组 / 对象）被洗成合法数字，签到积分、额外奖励、邀请人数出现虚假读数
// （「今日签到 +1 积分」「已完成 3 人」）。0.1.34 已在 fetchCredits 修过同一类缺口，
// 本模块把该口径集中一处，供 checkin / invite / croli-account 共用。
//
// 只放行两类输入：有限数字、以及形如 "12" / "-3.5" / "1e3" 的十进制数字字符串。
// 布尔、数组、对象、null、空串、十六进制串、"Infinity"/"NaN" 一律不接受。

const NUMERIC_STRING = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** 是否为可接受的金额/计数形状（有限数字或十进制数字字符串）。 */
export function isNumericLike(value) {
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value === "string") {
    const text = value.trim()
    return text !== "" && NUMERIC_STRING.test(text) && Number.isFinite(Number(text))
  }
  return false
}

/**
 * 非负金额（积分/余额）：坏形状与负数归 fallback（默认 0）。
 * 不做取整——保留上游给的小数口径，由调用方决定是否 floor。
 */
export function creditAmount(value, { fallback = 0 } = {}) {
  if (!isNumericLike(value)) return fallback
  const n = Number(value)
  return n >= 0 ? n : fallback
}

/** 非负整数（积分/人数）：在 creditAmount 之上向下取整。 */
export function creditCount(value, { fallback = 0 } = {}) {
  return Math.floor(creditAmount(value, { fallback }))
}

/**
 * 正数且不超过 max 的数值（TTL / epoch 秒这类「必须为正」的上游字段）。
 * 0.1.44：与 creditAmount 共用 isNumericLike 闸门——旧式裸 `Number(x)` + isFinite
 * 把 true→1 洗成合法值：Clerk `expires_in:true` 变 1 秒 TTL（宿主立刻判过期 →
 * 续期风暴 → 一次性 refresh_token 连环消耗 → 永久掉登录）；auth.json `expires_at:true`
 * 变 1000ms（1970）→ 导入即过期。坏形状/非正/超上限一律归 fallback。
 */
export function positiveBounded(value, { max = Number.MAX_SAFE_INTEGER, fallback = 0 } = {}) {
  if (!isNumericLike(value)) return fallback
  const n = Number(value)
  return n > 0 && n <= max ? n : fallback
}