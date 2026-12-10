// src/guard.mjs —— 按账号合规护栏（对插件里所有 Croli 账号一视同仁）
//
// 依据封号证据链做的**合规向**防护：把请求节奏压回个人交互式使用范围，
// 429/5xx 退避，封禁后全路径停打并提示申诉。不含任何设备指纹/IP/身份伪装或绕过逻辑。
//
// 状态按账号隔离：一个号被封不影响其他号；同一账号的网关/账户接口共享封禁与冷却。

import { CODES, isBanned } from "./http.mjs"

const guards = new Map()

const WINDOW_MS = 60_000
const WINDOW_MAX = 20 // 60 秒窗口内最多 20 次模型调用（社区实测 ~30 次短时密集即触发封禁，留足余量）
const DAILY_MAX = 500 // 单账号每自然日模型调用预算
const BACKOFF_BASE_MS = 15_000
const BACKOFF_CAP_MS = 15 * 60_000
const MAX_QUEUE_WAIT_MS = 5_000

function fail(message, status, code) {
  return Object.assign(new Error(String(message)), { status, code })
}

export function accountKeyOf(auth) {
  return String(auth?.metadata?.userId || auth?.uid || auth?.access || auth?.key || "anonymous")
}

/** 本地自然日键（不用 UTC：东八区用 UTC 会在 08:00 才重置预算）。 */
export function localDayKey(now = Date.now()) {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

export function guardOf(auth) {
  const key = accountKeyOf(auth)
  let g = guards.get(key)
  if (!g) {
    g = {
      banned: false,
      cooldownUntil: 0,
      backoffMs: 0,
      lastAt: 0,
      window: [],
      dayKey: "",
      dayCount: 0,
      inFlight: 0,
      // 账户侧业务缓存（首聊日上限 / 邀请 TTL）
      chatDay: "",
      chatDone: false,
      inviteAt: 0,
      inviteRecord: null,
    }
    guards.set(key, g)
  }
  return g
}

/** 只读诊断快照。 */
export function guardState(auth) {
  const g = guardOf(auth)
  const now = Date.now()
  return {
    banned: g.banned,
    cooldownUntil: g.cooldownUntil,
    backoffMs: g.backoffMs,
    windowCount: g.window.filter((t) => now - t < WINDOW_MS).length,
    dayCount: g.dayCount === undefined ? 0 : g.dayCount,
    inFlight: g.inFlight ?? 0,
  }
}

/** 403 banned 显式置封禁；封禁态对所有账号接口与网关请求生效。 */
export function markGuardBanned(auth) {
  guardOf(auth).banned = true
}

export function noteGuardFailure(auth, error) {
  const g = guardOf(auth)
  const status = Number(error?.status)
  if (isBanned(status, error?.data ?? { message: error?.message })) {
    g.banned = true
    return
  }
  if (status === 429 || (status >= 500 && status <= 599)) {
    g.backoffMs = Math.min((g.backoffMs || BACKOFF_BASE_MS) * 2, BACKOFF_CAP_MS)
    g.cooldownUntil = Date.now() + g.backoffMs
  }
}

export function noteGuardSuccess(auth) {
  const g = guardOf(auth)
  g.backoffMs = 0
  g.cooldownUntil = 0
}

export function assertGuardAllowed(auth, { kind = "write" } = {}) {
  const g = guardOf(auth)
  if (g.banned) {
    throw fail(
      "Croli 账号已被上游封禁（403），所有请求已在本地停止；请通过 Croli 官方条款页联系邮箱申诉，或改用官方客户端与合规账号",
      403,
      CODES.invalidRequest,
    )
  }
  // 退避只约束会消耗额度的写路径；额度/目录这类只读 GET 不该被一次抖动连带停掉。
  if (kind === "write" && Date.now() < g.cooldownUntil) {
    throw fail(
      `Croli 账号退避冷却中（至 ${new Date(g.cooldownUntil).toLocaleTimeString()}），本次请求未发出`,
      429,
      CODES.rateLimited,
    )
  }
}

/**
 * 模型调用取号：最小间隔 + 60s 滑窗 + 每日预算 + 并发上限。
 * 排队超过 MAX_QUEUE_WAIT_MS 直接 429，不把压力转嫁给上游。
 */
export async function takeChatSlot(auth, { minIntervalMs = 1000, now = Date.now() } = {}) {
  assertGuardAllowed(auth)
  const g = guardOf(auth)
  g.window = (g.window ?? []).filter((t) => now - t < WINDOW_MS)
  if (g.window.length >= WINDOW_MAX) throw fail("Croli 账号请求过快（60 秒窗口上限），本次请求未发出", 429, CODES.rateLimited)
  const dayKey = localDayKey(now)
  if (g.dayKey !== dayKey) {
    g.dayKey = dayKey
    g.dayCount = 0
  }
  if (g.dayCount >= DAILY_MAX) throw fail("Croli 账号今日请求预算已用尽，本次请求未发出", 429, CODES.rateLimited)
  const wait = Math.max(0, (g.lastAt ?? 0) + minIntervalMs - now)
  if (wait > MAX_QUEUE_WAIT_MS) throw fail("Croli 账号请求过快（排队超时），本次请求未发出", 429, CODES.rateLimited)
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  assertGuardAllowed(auth)
  g.lastAt = Date.now()
  g.window.push(g.lastAt)
  g.dayCount += 1
  g.inFlight = (g.inFlight ?? 0) + 1
}

export function releaseChatSlot(auth) {
  const g = guardOf(auth)
  g.inFlight = Math.max(0, (g.inFlight ?? 0) - 1)
}