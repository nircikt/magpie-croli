// src/checkin.mjs —— 签到账单对账
//
// 签到接口直接回 creditsAwarded 时以它为准；只有拿到前后账单快照时才做差集，
// 避免把历史账单算成今天的奖励，也避免重复计算一次性奖励。

import { creditCount } from "./numeric.mjs"

export function billKey(item) {
  return String(item?.bill_id || item?.biz_id || `${item?.created_at ?? ""}:${item?.points ?? 0}:${item?.event_name ?? ""}`)
}

function positivePoints(value) {
  // 0.1.23：finite≥0 闸门与本仓 rewardOf/creditsAwarded/nonNeg 同口径。
  // 0.1.35：改用 numeric.creditCount——旧 `Math.floor(Number(value))` 会把 true→1、[5]→5
  // 强转成合法积分，签到对账凭空多出「+1/+5」虚假奖励。只放行数字与十进制数字字符串。
  return creditCount(value)
}

export function isPositiveGrant(item) {
  return positivePoints(item?.points) > 0
}

/**
 * 对账：before 为 null 表示没有前快照，保守返回 done（不把历史账单算成今天）。
 */
export function reconcileCheckin({
  before,
  after,
  keyOf = billKey,
  pointsOf = (item) => item?.points,
  extraCredit = 0,
  extraName = "额外奖励",
}) {
  const extra = positivePoints(extraCredit)

  if (before == null) {
    if (extra > 0) {
      return { outcome: "claimed", credit: extra, message: `${extraName} +${extra}` }
    }
    return { outcome: "done", credit: 0, message: "今日已签到" }
  }

  const seen = new Set((Array.isArray(before) ? before : []).map((item) => String(keyOf(item))))
  let credit = 0
  for (const item of Array.isArray(after) ? after : []) {
    const points = positivePoints(pointsOf(item))
    if (points <= 0) continue
    const key = String(keyOf(item))
    if (seen.has(key)) continue
    seen.add(key)
    credit += points
  }

  if (credit <= 0) {
    return { outcome: "done", credit: 0, message: "今日已签到" }
  }
  return { outcome: "claimed", credit, message: `今日签到 +${credit} 积分` }
}
