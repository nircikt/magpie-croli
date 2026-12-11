// src/guard.mjs —— 按账号合规护栏（对插件里所有 Croli 账号一视同仁）
//
// 依据封号证据链做的**合规向**防护：把请求节奏压回个人交互式使用范围，
// 429/5xx 退避，封禁后全路径停打并提示申诉。不含任何设备指纹/IP/身份伪装或绕过逻辑。
//
// 状态按账号隔离：一个号被封不影响其他号；同一账号的网关/账户接口共享封禁与冷却。

import { CODES, isBanned } from "./http.mjs"
import { fingerprint, rawCredentialOf } from "./credential.mjs"
import { isNumericLike } from "./numeric.mjs"
import { fileOf, readJson, writeJson } from "./store.mjs"

const guards = new Map()

// 持久化封禁/冷却/日预算：插件 off/on 或 magpie 重启后不能让已封号重新试探、
// 也不能把每日 500 次预算清零（这两条正是"防封"的核心）。滑窗与 inFlight 不落盘。
function guardFile(key) {
  return fileOf("croli-plus-guard", fingerprint(key))
}
const PERSISTED = ["banned", "cooldownUntil", "backoffMs", "dayKey", "dayCount", "chatDay", "chatDone", "lastSeenAt"]
// node --test 子进程带 NODE_TEST_CONTEXT：测试可以读预置状态，但绝不写生产状态文件。
const ephemeral = () => Boolean(process.env.NODE_TEST_CONTEXT)
function persistGuard(auth) {
  if (ephemeral()) return
  const key = accountKeyOf(auth)
  const g = guards.get(key)
  if (!g) return
  const data = {}
  for (const k of PERSISTED) data[k] = g[k]
  writeJson(guardFile(key), data)
}

const WINDOW_MS = 60_000
const WINDOW_MAX = 20 // 60 秒窗口内最多 20 次模型调用（社区实测 ~30 次短时密集即触发封禁，留足余量）
const DAILY_MAX = 500 // 单账号每自然日模型调用预算
const BACKOFF_BASE_MS = 15_000
export const BACKOFF_CAP_MS = 15 * 60_000
const MAX_QUEUE_WAIT_MS = 5_000

function fail(message, status, code) {
  return Object.assign(new Error(String(message)), { status, code })
}

export function accountKeyOf(auth) {
  // 必须与 credential.mjs 的 rawCredentialOf 优先级一致（key 先于 access）。
  // 旧版把 access 排在 key 前：记录同时有旧 access 与新 key 时，同一账号会算出
  // 两个不同的 guard 文件 → 封禁态/日预算分裂，已封号重新试探（破坏持久化目的）。
  // userId / uid 是跨续期稳定标识，优先用它们；最后才退到凭据指纹而非明文。
  return String(auth?.metadata?.userId || auth?.uid || rawCredentialOf(auth) || "anonymous")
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
      lastSeenAt: 0,
      inFlight: 0,
      // 账户侧业务缓存（首聊日上限 / 邀请 TTL）
      chatDay: "",
      chatDone: false,
      inviteAt: 0,
      inviteRecord: null,
    }
    const saved = readJson(guardFile(key))
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      // 0.1.10：逐字段定型——损坏存档（dayCount:"abc" / backoffMs:"abc" / banned:"false" / 1e309）
      // 曾让日预算被字符串拼接永久绕过、退避 NaN 被吞、误封。数值 finite+非负，布尔严格 true，日键形状校验。
      // 0.1.38：改用 numeric 的严格定型——旧 `Number(v)` + finite 会把 true→1、[500]→500 洗成
      // 合法存档：dayCount:[500] 直接把当日全部模型调用锁成 429，backoffMs:true 把 15s 退避
      // 缩成 1ms。布尔/数组/对象/null/空串一律归 0；有限数字与非空数字字符串照常放行。
      const num = (v) => (isNumericLike(v) && Number(v) >= 0 ? Number(v) : 0)
      const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : "")
      for (const k of PERSISTED) {
        if (saved[k] === undefined) continue
        if (k === "banned" || k === "chatDone") g[k] = saved[k] === true
        else if (k === "dayKey" || k === "chatDay") g[k] = day(saved[k])
        else g[k] = num(saved[k])
      }
      // 0.1.8 时钟回拨：加载时把冷却 clamp 到 now+cap，落盘的未来 cooldownUntil 不跨重启锁 N 小时。
      const nowMs = Date.now()
      g.cooldownUntil = Math.min(g.cooldownUntil, nowMs + BACKOFF_CAP_MS)
      // 0.1.12：lastSeenAt 同款 clamp——远未来（时钟前跳恢复 / 损坏存档 1e308）曾让 rolledBack 恒真、
      // 跨日预算门（takeChatSlot 的 at>=lastSeenAt）永久关闭 → 累计 500 次后账号永久本地 429 自 DoS。
      // clamp 到 now+cap 保留适度回拨防双花，把永久锁收敛为至多 cap 的有界锁（与 cooldown 口径对称）。
      g.lastSeenAt = Math.min(g.lastSeenAt, nowMs + BACKOFF_CAP_MS)
      const rolledBack = nowMs < g.lastSeenAt
      // 自然日切换：预算自动归零，但封禁态永久保留；回拨跨日不清零（防双花）。
      if (g.dayKey !== localDayKey() && !rolledBack) {
        g.dayKey = localDayKey()
        g.dayCount = 0
      }
      if (g.chatDay !== localDayKey() && !rolledBack) {
        g.chatDay = ""
        g.chatDone = false
      }
      g.lastSeenAt = Math.max(g.lastSeenAt, nowMs)
    }
    g.lastSeenAt = Math.max(Number(g.lastSeenAt) || 0, Date.now())
    // 0.1.8：新账号/无存档时 dayKey 不能留空——否则 takeChatSlot 的回拨门（at >= lastSeenAt）在首次调用为假，
    // dayKey 一直空着，第二次调用又"跨日"把 dayCount 清零（并发最小间隔用例偶发 1!=2 的根因）。
    if (!g.dayKey) g.dayKey = localDayKey()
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
    windowCount: g.window.filter((t) => t <= now && now - t < WINDOW_MS).length,
    dayCount: g.dayCount === undefined ? 0 : g.dayCount,
    inFlight: g.inFlight ?? 0,
  }
}

/** 403 banned 显式置封禁；封禁态对所有账号接口与网关请求生效。 */
export function markGuardBanned(auth) {
  guardOf(auth).banned = true
  persistGuard(auth)
}

export function noteGuardFailure(auth, error) {
  const g = guardOf(auth)
  const status = Number(error?.status)
  if (isBanned(status, error?.data ?? { message: error?.message })) {
    g.banned = true
    persistGuard(auth)
    return
  }
  if (status === 429 || (status >= 500 && status <= 599)) {
    // 首次退避 15s（不是 30s）：g.backoffMs=0 时直接用 BASE，连续失败才翻倍。
    g.backoffMs = Math.min(g.backoffMs ? g.backoffMs * 2 : BACKOFF_BASE_MS, BACKOFF_CAP_MS)
    g.cooldownUntil = Date.now() + g.backoffMs
    persistGuard(auth)
  }
}

export function noteGuardSuccess(auth) {
  const g = guardOf(auth)
  g.backoffMs = 0
  g.cooldownUntil = 0
  persistGuard(auth)
}

/** 0.1.8 时钟回拨：未来冷却一次性 clamp 到 now+cap 并写回（每次读重算 min 会永续锁 15min）。 */
export function effectiveCooldownUntil(g, now = Date.now()) {
  if ((g.cooldownUntil ?? 0) > now + BACKOFF_CAP_MS) g.cooldownUntil = now + BACKOFF_CAP_MS
  return g.cooldownUntil ?? 0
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
  // 0.1.8 时钟回拨：冷却超 now+cap 一次性 clamp 写回，未来时间戳不把写路径锁 N 小时。
  const cdUntil = effectiveCooldownUntil(g)
  if (kind === "write" && Date.now() < cdUntil) {
    throw fail(
      // 0.1.14：文案带 credit/余额（网关 creditWords）——本地 429 也走换号/冷却而非指数重试放大。
      `Croli 账号退避冷却中（credit/余额 请求频率保护，至 ${new Date(cdUntil).toLocaleTimeString()}），本次请求未发出`,
      429,
      CODES.rateLimited,
    )
  }
}

/**
 * 模型调用取号：最小间隔 + 60s 滑窗 + 每日预算（三道本地闸）。
 * 排队超过 MAX_QUEUE_WAIT_MS 直接 429，不把压力转嫁给上游。
 * 0.1.26：inFlight 仅诊断计数（guardState 暴露），不做并发闸——并发由宿主 magpie.maxConcurrency 治理。
 */
export async function takeChatSlot(auth, { minIntervalMs = 1000, now = Date.now(), signal } = {}) {
  assertGuardAllowed(auth)
  // 0.1.7：排队期间宿主取消要立即响应，且被取消的请求不扣日预算/滑窗名额。
  if (signal?.aborted) throw fail("Croli 请求已取消（排队期间宿主取消）", 499, CODES.aborted)
  const g = guardOf(auth)
  // C1：检查与改写之间隔 await 会让并发同读同睡同醒（窗口/日预算/最小间隔全失守）。
  // 循环复检：睡醒后重算三上限；最后一轮检查→改写同步完成，并发醒来的调用按微任务顺序被最小间隔推开。
  let at = now
  let queued = 0
  for (;;) {
    g.window = (g.window ?? []).filter((t) => t <= at && at - t < WINDOW_MS)
    if (g.window.length >= WINDOW_MAX) throw fail("Croli 账号请求过快（60 秒窗口上限，credit/余额 频率保护），本次请求未发出", 429, CODES.rateLimited)
    const dayKey = localDayKey(at)
    if (g.dayKey !== dayKey && at >= (g.lastSeenAt ?? 0)) {
      g.dayKey = dayKey
      g.dayCount = 0
    }
    if (g.dayCount >= DAILY_MAX) throw fail("Croli 账号今日请求预算已用尽（credit/余额 日预算保护），本次请求未发出", 429, CODES.rateLimited)
    const wait = Math.max(0, Math.min(g.lastAt ?? 0, at) + minIntervalMs - at)
    // 0.1.7：排队预算累计 ≤MAX_QUEUE_WAIT_MS（旧 attempt≤3 可叠到 ~15s，与注释承诺漂移）。
    if (queued + wait > MAX_QUEUE_WAIT_MS) throw fail("Croli 账号请求过快（排队超时，credit/余额 频率保护），本次请求未发出", 429, CODES.rateLimited)
    if (wait === 0) break
    queued += wait
    await new Promise((resolve, reject) => {
      let onAbort
      const t = setTimeout(() => {
        if (onAbort) signal?.removeEventListener("abort", onAbort)
        resolve()
      }, wait)
      t.unref?.()
      if (signal) {
        onAbort = () => {
          clearTimeout(t)
          reject(fail("Croli 请求已取消（排队期间宿主取消）", 499, CODES.aborted))
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
    })
    assertGuardAllowed(auth)
    at = Date.now()
  }
  assertGuardAllowed(auth)
  g.lastAt = Date.now()
  g.lastSeenAt = Math.max(g.lastSeenAt ?? 0, g.lastAt)
  g.window.push(g.lastAt)
  g.dayCount += 1
  g.inFlight = (g.inFlight ?? 0) + 1
  persistGuard(auth)
}

export function releaseChatSlot(auth) {
  const g = guardOf(auth)
  g.inFlight = Math.max(0, (g.inFlight ?? 0) - 1)
}

/** 首聊/邀请等账户侧业务缓存变更后落盘，重启不重复上报。 */
export function persistAccountGuard(auth) {
  persistGuard(auth)
}