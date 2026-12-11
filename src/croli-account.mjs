// src/croli-account.mjs —— 账户能力：Clerk 续期、每日任务、邀请
//
// 秘密只存在 magpie 的凭证对象里；邀请缓存只保存可公开的 code / URL / 统计。
// 所有账户接口都走 Clerk JWT（metadata.croliAccessToken），与模型调用的 csk_ 分开。
//
// 合规护栏（0.1.1-compliance）：封禁熔断 / 429·5xx 指数退避 / 每日首聊本地日上限 /
// 邀请 TTL 缓存。只做「减请求、明状态、止损」，不绕过任何上游判定、不伪造身份。

import { refreshOAuthToken } from "./oauth.mjs"
import { persistDesktopAuth, readDesktopAuth } from "./desktop-import.mjs"
import { accountJwtOf, fingerprint, rawCredentialOf, uidOf } from "./credential.mjs"
import { CODES, OFFICIAL_UA, errorText, readBody } from "./http.mjs"
import { accountKeyOf, assertGuardAllowed, effectiveCooldownUntil, guardOf, guardState, localDayKey, noteGuardFailure, noteGuardSuccess, persistAccountGuard } from "./guard.mjs"
import { exchangeRelayKey, vendorErrorOf } from "./croli.mjs"
import { inviteFallbackOf, readInviteCache, writeInviteCache } from "./invite.mjs"
import { creditAmount, isNumericLike } from "./numeric.mjs"

// 0.1.25：上游基址单一来源 context.mjs——不再本地重复声明字面量（域名迁移时漂移）。
import { CLERK_ISSUER, CREDITS_BASE } from "./context.mjs"
export { CREDITS_BASE }
export const CLERK_TOKEN_URL = `${CLERK_ISSUER}/oauth/token`
export const OPS_HOME_URL = `${CREDITS_BASE}/v1/ops/home`
export const OPS_CHECKIN_URL = `${CREDITS_BASE}/v1/ops/checkin`
export const OPS_EVENTS_URL = `${CREDITS_BASE}/v1/ops/events`
export const INVITE_CODE_URL = `${CREDITS_BASE}/v1/invite/code`
export const INVITE_LIST_URL = `${CREDITS_BASE}/v1/invite/list?limit=1`

function fail(message, status, code, extra = {}) {
  return Object.assign(new Error(String(message)), { status, code, ...extra })
}

function secret(value) {
  const text = String(value ?? "").trim()
  return text && text.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(text) ? text : ""
}

function accountJwt(auth) {
  return secret(auth?.metadata?.croliAccessToken)
}

function expectedUid(auth) {
  return secret(auth?.metadata?.userId || auth?.uid)
}

function assertUidMatch(auth, candidateSub, source) {
  const expected = expectedUid(auth)
  if (!expected) throw fail("当前 Croli 账号缺少 userId，已阻止凭证回退；请重新一次性导入", 401, CODES.signInRequired)
  if (!candidateSub || candidateSub !== expected) {
    throw fail(`${source}与当前 Croli 账号不一致，已阻止跨账号凭证合并`, 409, CODES.concurrencyConflict)
  }
}

// 0.1.13：续期响应 access_token 坏形状时的止损——旧 refresh_token 已被上游一次性消耗，
// 若磁盘登录态正是刚消耗的那一代（refresh_token 血缘匹配），把轮换出的新 refresh_token 写回，
// 保留磁盘原 access_token/expires_at（垃圾 access_token 绝不落盘），官方客户端下次续期即可自愈。
async function salvageRotatedRefresh(auth, token, { env, platform }) {
  const expected = expectedUid(auth)
  const consumed = secret(auth?.refresh)
  const rotated = secret(token?.refreshToken)
  if (!expected || !consumed || !rotated || rotated === consumed) return false
  const found = await readDesktopAuth({ env, platform }).catch(() => null)
  if (!found || secret(found.document.refresh_token) !== consumed) return false
  return persistDesktopAuth(
    { accessToken: found.document.access_token, refreshToken: rotated, expiresAt: found.document.expires_at },
    { env, platform, expectedUid: expected },
  )
}

async function requestJson(url, { method = "GET", key = "", body, form, fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  // 0.1.10：fetch 与 readBody 共用同一超时 signal——body 被掐断不得归一 {} 当成功（假签到/假「没有任务」）。
  const signal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        "user-agent": OFFICIAL_UA,
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(form ? { body: form.toString() } : body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
      redirect: "error",
    })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    throw fail(
      `Croli 账户接口${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }
  let data
  try {
    data = await readBody(response, { signal })
  } catch (error) {
    throw fail(`Croli 账户接口响应体读取中断：${error?.message ?? error}`, 504, CODES.upstreamTimeout)
  }
  if (!response.ok) {
    // 0.1.10：裸 401（空/无识别文案）默认 sessionExpired，与 fetchJson 对齐，让会话自愈触发。
    throw fail(errorText(data) || `Croli 账户接口 HTTP ${response.status}`, response.status, data?.error?.code || data?.code || (response.status === 401 ? CODES.sessionExpired : CODES.upstreamError), { data })
  }
  // 200 + 业务错误信封：不能当成功数据（否则签到报"没有任务"、续期卡死、封禁漏检）。
  const vendor = vendorErrorOf(data)
  if (vendor) {
    const text = String(vendor.message ?? "上游业务错误")
    if (vendor.signIn) throw Object.assign(new Error(text), { status: vendor.status, code: vendor.code, signIn: vendor.signIn, data })
    throw fail(text, vendor.status, vendor.code, { data })
  }
  return data
}

// 护栏状态与网关共用 src/guard.mjs：一个 Croli 账号在任一路径被封/被限流，
// 两条路径立刻同时停；其他账号完全不受影响。
export function accountGuardState(auth) {
  return guardState(auth)
}

/** 账户接口统一入口：先过护栏，成功清零退避，失败记封禁/退避。 */
async function accountRequest(auth, url, opts = {}) {
  assertGuardAllowed(auth, { kind: opts?.method && opts.method !== "GET" ? "write" : "read" })
  const isRead = String(opts.method ?? "GET").toUpperCase() === "GET"
  try {
    const data = await requestJson(url, opts)
    // A read success does not prove the paid/write path has recovered.
    if (!isRead) noteGuardSuccess(auth)
    return data
  } catch (error) {
    // 0.1.14：只读 GET 的 5xx/网络抖动不得推高付费写路径的退避；
    // 429/封禁仍然共享（上游明确限流/封号，两条路径一起停）。
    if (!isRead || Number(error?.status) === 429 || Number(error?.status) === 403) noteGuardFailure(auth, error)
    throw error
  }
}

/** 账户接口 401 是否「会话被上游拒绝」。 */
export function isAccountSessionRejected(error) {
  if (!error) return false
  if (error.signIn === "expired") return true
  const status = Number(error.status)
  if (status !== 401) return false
  const text = String(error.message ?? "").toLowerCase()
  return /unauth|unauthenticated|expired|sign_in|sign in|登录/.test(text) || error.code === CODES.sessionExpired || error.code === CODES.signInRequired
}

/**
 * 用 refresh_token 续期，转新 csk_，并把轮换后的会话写回本机 auth.json。
 * 返回合并后的 auth（宿主 refresh 钩子只认合并结果，不给新字段会覆盖旧值）。
 */
export async function refreshAccount(auth, { fetchImpl = fetch, env = process.env, platform = process.platform } = {}) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const refreshToken = secret(auth?.refresh)
  if (!refreshToken) throw fail("没有 refresh_token，无法自动续期；请重新一次性导入", 401, CODES.signInRequired)
  // 0.1.10：先验身份再轮换——refresh_token 一次性，缺 userId 时若先轮换再 assertUidMatch 抛错，
  // 新 token 无处落地（磁盘/宿主都留死旧 token），双端掉登录。缺身份直接不消耗 token。
  if (!expectedUid(auth)) throw fail("当前 Croli 账号缺少 userId，已阻止凭证回退；请重新一次性导入", 401, CODES.signInRequired)

  // 0.1.20：续期响应坏形状（缺 access_token）时一次性 refresh_token 已被消耗——与 0.1.13 无 sub
  // 分支同款，尽力把轮换出的新 refresh_token 写回磁盘血缘，官方客户端下次续期即可自愈。
  let token
  try {
    token = await refreshOAuthToken(refreshToken, { fetchImpl })
  } catch (error) {
    if (error?.rotatedRefresh) await salvageRotatedRefresh(auth, { refreshToken: error.rotatedRefresh }, { env, platform }).catch(() => false)
    throw error
  }
  const payload = (() => {
    try {
      const part = token.accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
      return JSON.parse(Buffer.from(part, "base64").toString("utf8"))
    } catch {
      return {}
    }
  })()
  const sub = String(payload.sub ?? "")
  // 0.1.13：响应侧坏形状（非 JWT / 无 sub）不是跨账号合并——一次性 refresh_token 已被消耗，
  // 误归 409 会让新 token 无处落地、宿主持已消耗旧 token 重试 invalid_grant 双端永久掉登录。
  // 归 502 upstream_error，并在磁盘血缘匹配时尽力写回轮换后的 refresh_token（官方客户端可自愈）。
  if (!sub) {
    await salvageRotatedRefresh(auth, token, { env, platform }).catch(() => false)
    throw fail("Clerk 续期响应 access_token 形状非法（非 JWT 或缺少 sub）；refresh_token 已消耗，请从本机客户端重新导入", 502, CODES.upstreamError)
  }
  assertUidMatch(auth, sub, "续期返回的会话")

  const expires = Date.now() + token.expiresIn * 1000
  // 先原子写回本机登录文件：refresh_token 已一次性轮换，不写回的话客户端与插件都会掉登录。
  await persistDesktopAuth(
    { accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: Math.floor(expires / 1000) },
    { env, platform, expectedUid: expectedUid(auth) },
  ).catch(() => false)

  // BUG：上轮凭据改顶层 key 后，这里还只读 access → 降级分支永远抛错（relay 抖动即掉登录）。
  const existing = rawCredentialOf(auth)
  let relay
  try {
    relay = await exchangeRelayKey(token.accessToken, { fetchImpl })
  } catch (error) {
    if (!existing.startsWith("csk_")) throw error
    // relay 目录暂时不可用：保留旧 csk Key，聊天不受影响。
    relay = { key: existing, matchedModels: 0 }
  }

  return {
    key: relay.key,
    refresh: token.refreshToken,
    expires,
    metadata: {
      ...metadata,
      kind: "croli-gateway-key",
      croliAccessToken: token.accessToken,
      croliExpiresAt: new Date(expires).toISOString(),
    },
  }
}

export async function fetchOpsHome(auth, { fetchImpl = fetch } = {}) {
  const jwt = accountJwt(auth)
  if (!jwt) throw fail("纯 API Key 没有账户任务凭证；请重新一次性导入", 401, CODES.signInRequired)
  const data = await accountRequest(auth, OPS_HOME_URL, { key: jwt, fetchImpl })
  // 0.1.13：形状闸——200 垃圾体（HTML 挑战页 {_text}/数组/programs 非数组）不得当「没有任务」假阴性，
  // 也不得让 findTask 抛裸 TypeError（被 trackConversation catch{} 吞掉零诊断）。坏形状必抛有形状错误。
  if (!data || typeof data !== "object" || Array.isArray(data) || data._text !== undefined) {
    throw fail("Croli ops/home 响应形状非法（非 JSON 对象）", 502, CODES.upstreamError)
  }
  if (data.programs != null && !Array.isArray(data.programs)) {
    throw fail("Croli ops/home 响应 programs 形状非法（须为数组或 null）", 502, CODES.upstreamError)
  }
  for (const program of Array.isArray(data.programs) ? data.programs : []) {
    if (program != null && typeof program !== "object") {
      throw fail("Croli ops/home 响应 program 形状非法", 502, CODES.upstreamError)
    }
    if (program?.tasks != null && !Array.isArray(program.tasks)) {
      throw fail("Croli ops/home 响应 tasks 形状非法（须为数组或 null）", 502, CODES.upstreamError)
    }
  }
  return data
}

/**
 * 账户接口认证失败时，按账号 single-flight 续期一次，然后只重试一次。
 * 网络错误、5xx 原样抛出，不误标登录失效。
 */
export async function withAccountSessionRecovery(auth, operation, { renew, fetchImpl = fetch } = {}) {
  try {
    return { value: await operation(auth), auth }
  } catch (error) {
    if (!isAccountSessionRejected(error) || typeof renew !== "function") throw error
    const renewed = await renew(auth)
    if (!renewed || typeof renewed !== "object") throw error
    // 0.1.8（C5）：renewed 可能是回放窗里比当前 auth 更旧的凭据——按 expires 取较新者为主，
    // 不让旧缓存覆盖新导入的凭据/JWT。
    const next = Number(renewed?.expires ?? 0) >= Number(auth?.expires ?? 0)
      ? { ...auth, ...renewed, metadata: { ...(auth?.metadata ?? {}), ...(renewed.metadata ?? {}) } }
      : { ...renewed, ...auth, metadata: { ...(renewed.metadata ?? {}), ...(auth?.metadata ?? {}) } }
    return { value: await operation(next), auth: next }
  }
}

export function findTask(home, key) {
  // 0.1.13：Array.isArray 归一（与 taskDone/rewardOf 同款）——非数组坏形状不抛裸 TypeError。
  const programs = Array.isArray(home?.programs) ? home.programs : []
  for (const program of programs) {
    const tasks = Array.isArray(program?.tasks) ? program.tasks : []
    for (const task of tasks) if (task?.key === key) return task
  }
  return null
}

function taskDone(task) {
  if (["claimed", "completed", "complete", "done"].includes(String(task?.status ?? ""))) return true
  // 0.1.10：milestones 非数组（上游坏形状 {}）曾抛裸 TypeError 无 status/code；归一为数组再判。
  const milestones = Array.isArray(task?.milestones) ? task.milestones : []
  return milestones.some((m) => ["claimed", "completed", "done"].includes(String(m?.status ?? "")))
}

function rewardOf(task) {
  const milestones = Array.isArray(task?.milestones) ? task.milestones : []
  // 0.1.10：与 checkinToday 的 creditsAwarded 闸门同口径——坏形状/负数归 0。
  // 0.1.35：改用 numeric.creditAmount——旧 Number() 把 true→1、[5]→5 强转成合法奖励。
  // 0.1.44：选择器与 credits 同口径走 numeric 闸门——旧 `Number(m?.index) === 0` 把
  // null/[]/""/false 全洗成 0，选中错误档位（实测首档 index:null credits 9 被当成
  // index 0 的奖励上报，真实 index 0 档只有 3）。只认数字 0 与数字字符串 "0"。
  const zero = milestones.find((m) => isNumericLike(m?.index) && Number(m.index) === 0)
  return creditAmount(zero?.credits ?? 0)
}

/** 每日签到：先看任务状态，未签才 POST；返回 { outcome, credit, streak, message }。 */
export async function checkinToday(auth, { fetchImpl = fetch } = {}) {
  const home = await fetchOpsHome(auth, { fetchImpl })
  const task = findTask(home, "daily-checkin")
  if (!task) return { outcome: "ineligible", message: "当前账户没有每日签到任务" }
  if (taskDone(task)) {
    return { outcome: "done", credit: 0, streak: task.streak ?? undefined, message: `今日已签到 · 连续 ${task?.streak?.current ?? 0} 天` }
  }
  const result = await accountRequest(auth, OPS_CHECKIN_URL, {
    method: "POST",
    key: accountJwt(auth),
    body: { taskId: task.id },
    fetchImpl,
  })
  // 0.1.10：去掉 ??0——缺失 creditsAwarded 必须落到下方闸门抛 502，不能假成功 +0。
  // 0.1.35：先定型再转换——旧 Number() 把 true→1、[9]→9 强转成合法积分，签到虚报 +1/+9。
  const rawCredit = result.creditsAwarded
  if (!isNumericLike(rawCredit) || Number(rawCredit) < 0) throw fail("签到响应缺少有效 creditsAwarded", 502, CODES.upstreamError)
  const credit = Number(rawCredit)
  if (result.alreadyCheckedIn === true) {
    return { outcome: "done", credit: 0, streak: result.streak ?? undefined, message: `今日已签到 · 连续 ${result?.streak?.current ?? 0} 天` }
  }
  if (!Number.isFinite(credit) || credit < 0) throw fail("签到响应缺少有效 creditsAwarded", 502, CODES.upstreamError)
  return {
    outcome: "claimed",
    credit,
    streak: result.streak ?? undefined,
    message: `今日签到 +${credit} 积分 · 连续 ${result?.streak?.current ?? 0} 天`,
  }
}

/**
 * 真实对话完成后上报每日首聊任务，并尝试领奖。
 * 合规护栏：每账号每天最多走一次完整上报链；已完成当天不再发任何请求；
 * 封禁/冷却态直接本地返回，不打上游。
 */
const chatInflight = new Map()

export async function recordDailyConversation(auth, model, { fetchImpl = fetch } = {}) {
  const g = guardOf(auth)
  const today = localDayKey()
  // ISO local day keys sort chronologically. Never replace a completed future
  // day with a rolled-back day, or returning to the original day posts twice.
  if (g.chatDone && g.chatDay >= today) return { ok: true, status: "done", credit: 0 }
  if (g.banned || Date.now() < effectiveCooldownUntil(g)) return { ok: false, status: "guarded" }
  // 0.1.8：按账号+日合并并发双链（maxConcurrency=2 曾实发 2×events/2×claim）。
  const key = `${accountKeyOf(auth)}\n${today}`
  const running = chatInflight.get(key)
  if (running) return running
  const promise = runDailyChain(auth, model, { fetchImpl }, g, today).finally(() => chatInflight.delete(key))
  chatInflight.set(key, promise)
  return promise
}

async function runDailyChain(auth, model, { fetchImpl }, g, today) {
  const home = await fetchOpsHome(auth, { fetchImpl })
  const task = findTask(home, "daily-first-chat")
  if (!task) return { ok: false, status: "ineligible" }
  if (taskDone(task)) {
    g.chatDay = today
    g.chatDone = true
    g.lastSeenAt = Math.max(g.lastSeenAt ?? 0, Date.now())
    persistAccountGuard(auth)
    return { ok: true, status: "done", credit: 0 }
  }
  const identity = String(auth?.metadata?.userId || auth?.uid || auth?.access || auth?.key || "account")
  const eventId = `magpie-croli-plus-${fingerprint(identity)}-${task.periodKey}`
  await accountRequest(auth, OPS_EVENTS_URL, {
    method: "POST",
    key: accountJwt(auth),
    body: {
      eventKey: task.eventKey,
      eventId,
      metadata: { source: "magpie-croli-plus", model: String(model || "unknown").slice(0, 128) },
    },
    fetchImpl,
  })
  let after = await fetchOpsHome(auth, { fetchImpl })
  let current = findTask(after, "daily-first-chat")
  if (!taskDone(current) && current?.status === "claimable") {
    await accountRequest(auth, `${CREDITS_BASE}/v1/ops/tasks/${current.id}/claim`, {
      method: "POST",
      key: accountJwt(auth),
      body: { milestoneIndex: 0, periodKey: current.periodKey },
      fetchImpl,
    })
    after = await fetchOpsHome(auth, { fetchImpl })
    current = findTask(after, "daily-first-chat")
  }
  if (taskDone(current)) {
    g.chatDay = today
    g.chatDone = true
    g.lastSeenAt = Math.max(g.lastSeenAt ?? 0, Date.now())
    persistAccountGuard(auth)
    return { ok: true, status: "claimed", credit: rewardOf(current) }
  }
  // 0.1.8：reported 也记日上限，否则「每天至多一次完整上报链」失守。
  g.chatDay = today
  g.chatDone = true
  g.lastSeenAt = Math.max(g.lastSeenAt ?? 0, Date.now())
  persistAccountGuard(auth)
  return { ok: true, status: "reported", credit: 0 }
}

/** 读当前账号的邀请码与邀请统计；结果写缓存，失败回退缓存；成功结果 10 分钟 TTL。 */
const INVITE_FAIL_TTL_MS = 30_000
export async function ensureInvite(auth, { fetchImpl = fetch } = {}) {
  // 0.1.8：uid 空时回退 uidOf（凭据指纹），不让所有无 uid 账号共享同一邀请缓存文件。
  const uid = uidOf(auth)
  const g = guardOf(auth)
  if (g.inviteRecord && g.inviteAt <= Date.now() && Date.now() - g.inviteAt < 10 * 60_000) return g.inviteRecord
  const cached = uid ? readInviteCache(uid) : null
  // 0.1.13：失败负缓存——故障/限流期每次 usage 都重打上游（退避对 read 路径无效），
  // 与「减请求、止损」护栏目的漂移。30s 内直接回退缓存/null，不再打已挣扎的上游。
  if (g.inviteFailAt && Date.now() - g.inviteFailAt < INVITE_FAIL_TTL_MS) return cached ?? null
  try {
    const [data, stats] = await Promise.all([
      accountRequest(auth, INVITE_CODE_URL, { key: accountJwt(auth), fetchImpl }),
      accountRequest(auth, INVITE_LIST_URL, { key: accountJwt(auth), fetchImpl }).catch(() => null),
    ])
    const code = String(data?.code ?? data?.inviteCode ?? "").trim()
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code)) throw new Error("邀请码形状无效")
    const record = writeInviteCache(uid, {
      code,
      inviterRewardCredits: data?.inviterRewardCredits,
      inviteeRewardCredits: data?.inviteeRewardCredits,
      completedCount: stats?.completedCount ?? stats?.totalCount,
      totalRewardCredits: stats?.totalRewardCredits,
    })
    const out = record || inviteFallbackOf(code, data, stats)
    g.inviteAt = Date.now()
    g.inviteRecord = out
    g.inviteFailAt = 0
    return out
  } catch (error) {
    // 0.1.13：会话类 401 不进负缓存——withAccountSessionRecovery 马上会带续期后的新凭据重试，
    // 负缓存只拦上游故障/限流（5xx/429/网络/形状），否则自愈重试被自己刚记的失败时刻吞掉。
    if (!isAccountSessionRejected(error)) g.inviteFailAt = Date.now()
    if (cached) return cached
    throw error
  }
}