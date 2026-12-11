// src/croli.mjs —— Croli 网关适配
//
// 运行时只用已保存的网关 Key（csk_）发请求，不依赖官方客户端进程。
// 设备签名来自本机凭据；读不到时降级为不签名请求，让上游自己判断
// （而不是在本地编一个错误、让用户误以为插件坏了）。

import { deviceSignHeaders } from "./device-sign.mjs"
import { rawCredentialOf } from "./credential.mjs"
import { CODES, OFFICIAL_UA, errorResponse, errorText, isBanned, readBody } from "./http.mjs"
import { ensureStreamUsage, rewriteJsonBody, rewriteJsonBodyPreservingShape, isEmptyByteBody, jsonBodyTextOf, stripModelPrefix } from "./request-rewrite.mjs"
import { creditAmount, isNumericLike, positiveBounded } from "./numeric.mjs"
import { isModelUnserved } from "./status.mjs"
import { BASE, CREDITS_BASE, MODEL_SPECS, RELAY_SEARCH, UNUSABLE, isUsableModel, isSafeModelId, liveModelEntry } from "./context.mjs"
import { readDesktopAuth } from "./desktop-import.mjs"
import { takeSseLines } from "./sse-lines.mjs"
import { assertGuardAllowed, markGuardBanned, noteGuardFailure, noteGuardSuccess, releaseChatSlot, takeChatSlot } from "./guard.mjs"

export { BASE }

// 0.1.25：credits 基址单一来源 context.CREDITS_BASE——旧内联字面量在上游域名迁移时会与
// OPS/邀请等端点分裂（余额仍打旧域名）。与 BASE/RELAY_SEARCH 同源派生。
export const CREDITS_BALANCE = `${CREDITS_BASE}/v1/account/balance`

function fail(message, status, code) {
  return Object.assign(new Error(String(message)), { status, code })
}

function cleanSecret(value) {
  const secret = String(value ?? "").trim()
  if (!secret || secret.length > 4096 || /[\u0000-\u001f\u007f]/.test(secret)) return ""
  return secret
}

export function gatewayKeyOf(auth) {
  return cleanSecret(rawCredentialOf(auth))
}

function assertKey(auth) {
  const key = gatewayKeyOf(auth)
  if (!key) throw fail("未配置 Croli 网关 API Key", 401, CODES.signInRequired)
  if (/^eyJ[A-Za-z0-9_-]+\./.test(key)) {
    throw fail("这里需要 csk_ 网关 Key，不是 Croli 登录 JWT；请用一次性导入或改填网关 Key", 401, CODES.signInRequired)
  }
  return key
}

function authHeaders(key, json = false) {
  return {
    "user-agent": OFFICIAL_UA,
    accept: "application/json",
    authorization: `Bearer ${key}`,
    ...(json ? { "content-type": "application/json" } : {}),
  }
}

function deviceHeadersOrEmpty(input) {
  try {
    return deviceSignHeaders(input)
  } catch (error) {
    if (error?.code === "croli_device_credential_missing") return {}
    throw error
  }
}

/**
 * A1/A9：识别藏在 200 响应体里的厂商业务错误（error 对象/字符串、error_code/error_msg）。
 * 合法成功信封（code:200/"success"/"0"）不算错误。
 */
function classifyVendorError(message, fallback) {
  // 0.1.17：camelCase 错误码（QuotaExceeded/TooManyRequests/BillingHardLimitReached）在大小写边界插空格，
  // 让字母-only 环视与「too many requests」等空格短语命中；全小写子串（accreditation/unbalanced）不受影响。
  const text = String(message ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  // A3/J16：200 信封里的额度/欠费错误归一 429 + credit 文案，避免网关 failRate 指数重试且不换号。
  // 0.1.15：裸 insufficient 会把 "insufficient permissions" 误归 429 额度（应落 502/403）。
  // 0.1.16：\b 词边界把下划线当 word 字符，quota_exceeded/credit_balance_exhausted 等漏判 502——
  // 改用字母-only 环视（下划线/数字不算字母，仍拒 accreditation/unbalanced 子串）；
  // 中文补 (额度|积分)(已)?(不足|耗尽|用尽|用完)（croli 用「积分」，旧表只有额度不足/已用尽）。
  // 0.1.17：补 billing（OpenAI billing_hard_limit_reached）/arrearage（欠费英文）/throttl（节流词族）→ 429。
  if (/余额|欠费|充值|(额度|积分)(已)?(不足|耗尽|用尽|用完)|(?<![A-Za-z])credits?(?![A-Za-z])|(?<![A-Za-z])balance(?![A-Za-z])|(?<![A-Za-z])quota(?![A-Za-z])|(?<![A-Za-z])billing(?![A-Za-z])|arrearage|throttl|insufficient[ _-]?(quota|balance|credit|funds?)|rate.?limit|too many requests/i.test(text)) {
    return { status: 429, code: CODES.rateLimited, retryAfter: 60 }
  }
  if (/unauthenticated|session.?expired|invalid[_ -]?api[_ -]?key|invalid[_ -]?token|登录态|登录已失效|未登录|请重新登录|token.*(invalid|expired)/i.test(text)) {
    return { status: 401, code: CODES.sessionExpired, signIn: "expired" }
  }
  // 0.1.17：account_deactivated 是账号级停用（不可重试），归 403 而非 502 指数重试。
  // 0.1.22：封禁文案域与 http.isBanned 对齐（banned|封禁|被封）+ deactivated——旧窄正则
  // （has been banned|user .*banned|账号.*封禁）漏判 "Your account is banned"/"该账号被封"/裸 banned，
  // 200 信封封禁被归 502 瞬态，guard 不置 banned，封禁号经账户路径继续试探上游（破坏合规护栏）。
  if (/banned|封禁|被封|deactivated/i.test(text)) return { status: 403, code: CODES.invalidRequest }
  return fallback
}

export function vendorErrorOf(data) {
  if (!data || typeof data !== "object") return null
  // 只放行明确的成功码，不用 200-299 区间一刀切：上游可能用裸 code:201/299
  // 表示业务错误，区间放行会把 "code:299 + quota exceeded" 当成功 → 空回复。
  const okCode = (v) => v == null || v === "" || ["0", "200", "success", "ok"].includes(String(v).toLowerCase())
  const fallback = { status: 502, code: CODES.upstreamError }
  const err = data.error
  if (err && typeof err === "object" && (err.message || (err.code && !okCode(err.code)))) {
    // error.code 也要过白名单：{"error":{"code":200}} 是成功信封，不能被当错误文案。
    return { ...classifyVendorError(String(err.message ?? err.code), fallback), message: String(err.message ?? err.code) }
  }
  if (typeof err === "string" && err.trim()) {
    return { ...classifyVendorError(err.slice(0, 300), fallback), message: err.slice(0, 300) }
  }
  const code = data.error_code ?? data.errcode
  const msg = data.error_msg ?? data.errmsg
  if (!okCode(code) && msg) {
    const message = `${code}: ${msg}`
    return { ...classifyVendorError(message, fallback), message }
  }
  const top = data.code
  if (!okCode(top) && (data.message || data.msg)) {
    const message = `${top}: ${data.message ?? data.msg}`
    return { ...classifyVendorError(message, fallback), message }
  }
  return null
}

async function fetchJson(url, { key, fetchImpl = fetch, timeoutMs = 30_000, method = "GET", body, extraHeaders = {} } = {}) {
  // 0.1.11：fetch 与 readBody 共用同一超时 signal——否则 200 响应头到达后 body 挂死/被掐断，
  // readBody 不知 signal 把中断吞成 {}，下游误报 404 model_not_found / 502 形状错而非 504 超时。
  const signal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { ...authHeaders(key, body !== undefined), ...extraHeaders },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      signal,
      redirect: "error",
    })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    throw fail(
      `Croli 接口${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }
  let data
  try {
    data = await readBody(response, { signal })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError" || signal.aborted
    throw fail(
      `Croli 接口${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }
  if (!response.ok) {
    const message = errorText(data) || `Croli 接口返回 HTTP ${response.status}`
    throw fail(message, response.status, data?.error?.code || data?.code || (response.status === 401 ? CODES.sessionExpired : CODES.upstreamError))
  }
  // 200 + JSON 业务错误信封：不能当成功数据返回（否则额度/目录/登录各自退化成
  // "缺字段"或假成功，且封禁/鉴权错误被包成 502 让自愈与熔断失效）。
  const vendor = vendorErrorOf(data)
  if (vendor) {
    const text = String(vendor.message ?? "上游业务错误")
    if (vendor.signIn) throw Object.assign(new Error(text), { status: vendor.status, code: vendor.code, signIn: vendor.signIn })
    throw fail(text, vendor.status, vendor.code)
  }
  return data
}

export async function fetchLiveModels(auth, { fetchImpl = fetch, deviceIdentity } = {}) {
  assertGuardAllowed(auth, { kind: "read" })
  const key = assertKey(auth)
  const url = `${BASE}/models`
  const data = await fetchJson(url, {
    key,
    fetchImpl,
    extraHeaders: deviceHeadersOrEmpty({ sk: key, method: "GET", url, body: null, identity: deviceIdentity }),
  })
  if (!Array.isArray(data.data)) throw fail("Croli /models 缺少 data 数组", 502, CODES.upstreamError)
  // 0.1.15：上游重复 id 去重——重复条目会让宿主目录出现两份同名模型。
  // 0.1.45：再加危险键闸（isSafeModelId）——__proto__/toString/hasOwnProperty/constructor
  // 这类 id 会改目录对象原型或覆盖其方法（模型静默丢失 / 宿主 TypeError）。
  const seen = new Set()
  const rows = data.data.filter((row) => {
    const id = String(row?.id ?? "").trim()
    if (!id || !isSafeModelId(id) || UNUSABLE.has(id) || seen.has(id)) return false
    seen.add(id)
    return true
  })
  return rows.map(liveModelEntry)
}

/** 用 Clerk JWT 在 relay 目录里换一个 csk_ 网关 Key。 */
export async function exchangeRelayKey(jwt, { fetchImpl = fetch } = {}) {
  const token = cleanSecret(jwt)
  if (!/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    throw fail("Croli auth.json 中没有有效 access_token", 401, CODES.sessionExpired)
  }
  const data = await fetchJson(RELAY_SEARCH, { key: token, fetchImpl })
  const resources = Array.isArray(data.resources) ? data.resources : []
  const candidates = resources
    .map((resource) => {
      const key = cleanSecret(resource?.sk ?? resource?.apiKey)
      const endpoint = String(resource?.url ?? resource?.endpoint ?? "").replace(/\/+$/, "")
      const models = Array.isArray(resource?.models) ? resource.models : []
      const usable = MODEL_SPECS.filter((spec) => isUsableModel(spec.id) && models.includes(spec.id)).length
      return { resource, key, endpoint, usable, modelCount: models.length }
    })
    // 0.1.15：白名单漂移——只含未知新模型的资源同样可登录（目录保守透传）；
    // 已知模型数只作排序优先级，不再作硬门槛（否则上游整体换代时登录直接 404）。
    .filter((item) => item.key && item.endpoint === BASE)
    .sort((a, b) => b.usable - a.usable || b.modelCount - a.modelCount)
  if (!candidates.length) {
    const endpoints = [...new Set(resources.map((r) => String(r?.url ?? r?.endpoint ?? "").replace(/\/+$/, "")).filter(Boolean))]
    const withKey = resources.filter((r) => cleanSecret(r?.sk ?? r?.apiKey)).length
    throw fail(
      `免费资源中没有可用的 Croli 网关 Key（上游 ${resources.length} 个资源；带 Key ${withKey} 个；网关地址：${endpoints.join(" / ") || "无"}）`,
      404,
      CODES.modelNotFound,
    )
  }
  const selected = candidates[0]
  return { key: selected.key, endpoint: selected.endpoint, matchedModels: selected.usable }
}

export function jwtPayload(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    return JSON.parse(Buffer.from(part, "base64").toString("utf8"))
  } catch {
    return {}
  }
}

/**
 * 从本机登录态一次性导入：读 auth.json → relay 换网关 Key。
 * 返回的 metadata 同时保留账户 JWT，用于积分 / 签到 / 邀请。
 */
export async function importDesktopKey({ authFile, fetchImpl = fetch, env = process.env, platform = process.platform } = {}) {
  const found = await readDesktopAuth({ authFile, env, platform })
  if (!found) throw fail("没有读到 Croli 登录态：auth.json 不存在（请先安装并登录 Croli 官方客户端）", 401, CODES.signInRequired)
  const document = found.document
  const payload = jwtPayload(String(document.access_token ?? ""))
  // 0.1.10：无 sub 的 JWT 无法建立账号身份（uid/guard/续期全失守），导入即拒绝，不埋「首续期丢 token」雷。
  if (!payload.sub) throw fail("Croli 登录态缺少账号标识（JWT sub），请重新登录官方客户端后再导入", 401, CODES.sessionExpired)
  const exchanged = await exchangeRelayKey(document.access_token, { fetchImpl })
  // 0.1.44：epoch 秒走 numeric 单一来源闸门——旧 `Number(document.expires_at) > 0` 把
  // true→1 洗成 1 秒（*1000 = 1970-01-01T00:00:01Z）→ 导入即过期；[1765000000]→合法过去时刻。
  // 坏形状归 0 走「无过期时间」兜底，与巨数/垃圾同款止损，不毁整次导入。
  const expSec = positiveBounded(document.expires_at, { max: 8.64e12 }) || positiveBounded(payload.exp, { max: 8.64e12 })
  const rawExp = expSec > 0 ? expSec * 1000 : 0
  // 0.1.8：巨数/垃圾 expires_at 会让 toISOString 抛 RangeError 毁掉整次导入；超 Date 上限归 0 走兜底。
  const expiresAt = Number.isFinite(rawExp) && rawExp > 0 && rawExp <= 8.64e15 ? rawExp : 0
  return {
    ...exchanged,
    uid: String(payload.sub || ""),
    refreshToken: cleanSecret(document.refresh_token),
    expiresAt,
    metadata: {
      kind: "croli-gateway-key",
      userId: String(payload.sub || ""),
      croliAccessToken: String(document.access_token ?? ""),
      ...(expiresAt ? { croliExpiresAt: new Date(expiresAt).toISOString() } : {}),
    },
    source: found.source,
  }
}

/** 积分余额 + 今日免费额度。 */
export async function fetchCredits(auth, { fetchImpl = fetch, now = Date.now, timeoutMs } = {}) {
  assertGuardAllowed(auth, { kind: "read" })
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const jwt = cleanSecret(metadata.croliAccessToken)
  if (!jwt) throw fail("API Key 模式不读取客户端额度；模型调用不受影响", 400, CODES.invalidRequest)
  const expiresAt = Date.parse(metadata.croliExpiresAt || "")
  if (Number.isFinite(expiresAt) && expiresAt <= now()) {
    throw fail("额度查询会话已过期；保存的 API Key 仍可继续调用", 401, CODES.sessionExpired)
  }
  const data = await fetchJson(CREDITS_BALANCE, { key: jwt, fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) })
  // 0.1.34：只靠 Number.isFinite(Number(x)) 挡不住 JS 强转假成功——null/""/false/[] → 0、
  // true → 1、[5] → 5 都被当成有效余额，额度卡显示「余额 0 积分」却并非真实读数，
  // 违反本函数「缺少有效 balance 必抛有形状错误」契约。只放行有限数字与非空数字字符串；
  // null/undefined/空串/布尔/对象/数组一律拒绝（0 是合法余额，不能被误杀）。
  const rawBalance = data.balance
  if (rawBalance == null || rawBalance === "" || typeof rawBalance === "boolean" || typeof rawBalance === "object" || !Number.isFinite(Number(rawBalance))) {
    throw fail("额度接口缺少有效 balance", 502, CODES.upstreamError)
  }
  const balance = Number(rawBalance)
  const trial = data.trial && typeof data.trial === "object" ? data.trial : null
  // 0.1.44：trial 三字段与 balance 同口径（0.1.34 只修了 balance，同函数内 trial 仍在裸 Number()）：
  // true→1、[2]→2 会造出「今日免费额度 2/1」虚假读数。dailyLimit/used 任一坏形状 →
  // 整个 trial 视同不可用（丢这一个窗口，余额窗口保留），remaining 走 creditAmount 闸门。
  const trialUsable = trial?.active === true && isNumericLike(trial.dailyLimitCredits) && isNumericLike(trial.usedCredits)
    && Number(trial.dailyLimitCredits) >= 0 && Number(trial.usedCredits) >= 0
  return {
    balance,
    trial: trialUsable
      ? {
          dailyLimit: Number(trial.dailyLimitCredits),
          used: Number(trial.usedCredits),
          remaining: creditAmount(trial.remainingCredits),
          nextResetAt: trial.nextResetAt,
          endsAt: trial.endsAt,
        }
      : null,
  }
}

function gatewayUrl(input) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url || ""
  const url = new URL(raw)
  const base = new URL(BASE)
  if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/`)) {
    throw fail("拒绝向非 Croli 网关地址转发 API Key", 400, CODES.invalidRequest)
  }
  return url.toString()
}

const SSE_IDLE_MS = 60_000
const HEAD_TIMEOUT_MS = 120_000
const SSE_TOTAL_MS = 600_000
// 0.1.9：空闲看门狗 timer 专属哨兵，与真实 read 拒绝分流文案。
const SSE_IDLE_SENTINEL = Symbol("croli-sse-idle")

/**
 * C4 空闲看门狗：pull 循环 + 每次 read 与「剩余空闲预算」race。
 * 只有非空 data: 帧（[DONE] 除外）续期 lastDataAt；`: keepalive` 注释不续期。
 * 空闲到期：cancel 上游 reader（断连接），补一条错误帧 + [DONE] 再 close，宿主不会挂死在半死流上。
 * 宿主取消：安静 close，不注入错误帧（499 语义在首字节阶段处理）。
 */
function watchSseIdle(body, { idleMs = SSE_IDLE_MS, totalMs = SSE_TOTAL_MS, hostSignal = null } = {}) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let startedAt = Date.now()
  let lastDataAt = startedAt
  let pending = ""
  // 0.1.11：当前未完整行是否为 data 行（含被 1MB cap 丢弃缓冲的超大 data 行）。
  // 单条大帧跨 chunk / 单行传输 > idleMs 时，完整行迟迟不到齐，旧实现只认完整行续期 → 误杀健康流。
  let dataInProgress = false
  let closed = false
  let ctrlRef = null
  const detach = () => hostSignal?.removeEventListener("abort", onHostAbort)
  // 0.1.7：流阶段宿主 signal-only abort 也要真断上游（0.1.6 监听在响应头到达即移除，
  // 持续 data 帧时看门狗永不查 aborted → 上游白耗 token）。看门狗自挂监听到流终结。
  const onHostAbort = () => {
    if (closed) return
    closed = true
    detach()
    try { ctrlRef?.close() } catch {}
    reader.cancel().catch(() => {})
  }
  if (hostSignal && !hostSignal.aborted) hostSignal.addEventListener("abort", onHostAbort, { once: true })
  const noteLines = (text) => {
    // 0.1.40：与 trackConversation 共用 takeSseLines——SSE 行结束符有 CRLF / CR / LF 三种，
    // 旧式只按 "\n" 切，裸 CR 流永远切不出完整行，lastDataAt 只能靠 dataInProgress 兜。
    const { lines, rest } = takeSseLines(pending + text)
    pending = rest
    for (const line of lines) {
      dataInProgress = false // 完成一行，剩余 pending 是新行的开头
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload && payload !== "[DONE]") lastDataAt = Date.now()
    }
    // 剩余 partial 若以 data: 开头 → data 行进行中（字节持续到达即续期，见 pull）。
    if (pending.startsWith("data:")) dataInProgress = true
    // 0.1.10：先消费完整行（续期 lastDataAt）再对剩余 partial 限 1MB——
    // 旧实现先清空再扫描，>1MB 的完整 data 帧被整体丢弃，健康大帧流被误判空闲断流。
    // 0.1.11：cap 丢弃缓冲但保留 dataInProgress 标志（sticky 到该行换行完成），超大 data 行不误杀。
    if (pending.length > 1_048_576) pending = ""
  }
  const idleEnd = (controller, readError = false, totalCap = false) => {
    if (closed) return
    closed = true
    detach()
    if (hostSignal?.aborted) {
      try { controller.close() } catch {}
      return reader.cancel().catch(() => {})
    }
    // H3：read 拒绝（网络错误）与真空闲的文案区分，别误导排障。
    const message = readError
      ? "Croli 上游流读取中断（网络错误或连接被重置），已断开连接"
      : totalCap
      ? `Croli 上游流总时长上限（${Math.round(totalMs / 1000)}s）已到，已断开连接`
      : `Croli 上游流空闲超时（${Math.round(idleMs / 1000)}s 无 data 帧），已断开连接`
    try {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        error: { message, type: CODES.streamIdle, code: CODES.streamIdle, status: 504 },
      })}\n\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    } catch {}
    return reader.cancel().catch(() => {})
  }
  return new ReadableStream({
    start(controller) {
      ctrlRef = controller
      if (hostSignal?.aborted) onHostAbort()
    },
    async pull(controller) {
      if (closed) return
      // 0.1.10：时钟回拨时 lastDataAt 落在未来，remaining 会被撑大到回拨量，
      // 半死流远超 idleMs 仍不断（实测回拨 10s → 看门狗 10s 不触发）。回拨即重置空闲预算。
      const now = Date.now()
      // 0.1.15：时钟回拨时重置总时长基准（与 lastDataAt 同款）——否则 now-startedAt 变负，总时长闸在时钟追平前永不触发。
      if (now < startedAt) startedAt = now
      if (totalMs > 0 && now - startedAt >= totalMs) return idleEnd(controller, false, true)
      if (now < lastDataAt) lastDataAt = now
      const remaining = Math.min(idleMs - (now - lastDataAt), totalMs > 0 ? totalMs - (now - startedAt) : Infinity)
      if (remaining <= 0) return idleEnd(controller, false, totalMs > 0 && now - startedAt >= totalMs)
      let timer
      let chunk
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(SSE_IDLE_SENTINEL), remaining)
            timer.unref?.()
          }),
        ])
      } catch (err) {
        // 0.1.9：timer 触发的真空闲 → 空闲超时文案；真实 read 拒绝 → 网络中断文案。
        return idleEnd(controller, err !== SSE_IDLE_SENTINEL, totalMs > 0 && Date.now() - startedAt >= totalMs)
      } finally {
        clearTimeout(timer)
      }
      if (closed) return
      if (chunk.done) {
        closed = true
        detach()
        try { controller.close() } catch {}
        return
      }
      controller.enqueue(chunk.value)
      const text = decoder.decode(chunk.value, { stream: true })
      // 0.1.11：data 行进行中且字节持续到达 → 续期空闲预算（单条大帧跨 chunk 不误杀；
      // keepalive 注释行 / 非 data 行不续期，维持 0.1.7 起的语义）。
      // 0.1.13：续期判定必须在 noteLines 之后——dataInProgress 由 noteLines 置位，
      // 旧排序让 data 行的首个 chunk 永远用上一行的旧 flag（false）不续期，
      // 接近 idleMs 才到达首 chunk 的健康流被误杀。wasData 兼顾上一行遗留的进行中状态。
      const wasData = dataInProgress
      noteLines(text)
      if ((wasData || dataInProgress) && text.length > 0) lastDataAt = Date.now()
    },
    cancel() {
      closed = true
      detach()
      return reader.cancel().catch(() => {})
    },
  })
}

/**
 * OpenAI 兼容请求直通：只改鉴权、模型前缀与 stream usage，
 * messages / system / tools 保持原样；Response 原样交回，不读流。
 */
export async function forwardRequest(input, init, auth, { fetchImpl = fetch, includeUsage = true, deviceIdentity, idleMs = SSE_IDLE_MS, totalMs = SSE_TOTAL_MS, headMs = HEAD_TIMEOUT_MS, bodyTimeoutMs = 30_000 } = {}) {
  let key
  let url
  try {
    key = assertKey(auth)
    url = gatewayUrl(input)
  } catch (error) {
    return errorResponse(error.message, error.status || 400, error.code || CODES.invalidRequest)
  }

  const request = input instanceof Request ? input : null
  const incoming = new Headers(init?.headers ?? request?.headers ?? {})
  const headers = { authorization: `Bearer ${key}`, "user-agent": OFFICIAL_UA }
  // 0.1.13：hop-by-hop / 禁改头不得透传——undici 对 transfer-encoding/upgrade/keep-alive 等
  // 直接抛 invalid header，旧名单缺项让本地头问题被误归 503 upstream_unavailable（宿主当上游故障 failover）。
  const HOP_BY_HOP = ["transfer-encoding", "connection", "te", "trailer", "upgrade", "keep-alive", "proxy-authorization", "proxy-authenticate", "proxy-connection"]
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase()
    if (["authorization", "x-api-key", "x-goog-api-key", "host", "content-length", "content-encoding", "user-agent"].includes(lower)) continue
    if (HOP_BY_HOP.includes(lower) || lower.startsWith("proxy-")) continue
    if (lower.startsWith("x-croli-device-") || ["x-croli-timestamp", "x-croli-nonce", "x-croli-signature"].includes(lower)) continue
    headers[name] = value
  }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) headers["content-type"] = "application/json"

  let body = init?.body
  if (body === undefined && request) {
    // H1：宿主传已消费的 Request 时 clone().text() 抛裸 "unusable"；
    // 必须归一成可读 400，不让 forwardRequest 裸 reject 到宿主 fetch 层。
    try {
      body = await request.clone().text()
    } catch (error) {
      return errorResponse(`请求体无法读取：${error?.message ?? error}`, 400, CODES.invalidRequest)
    }
  }
  if (typeof body === "string" || ArrayBuffer.isView(body) || body instanceof ArrayBuffer) {
    // 0.1.41：字节体与字符串体同口径改写。旧式只认 string，宿主传 Uint8Array/Buffer 时
    // 模型前缀不剥（上游只认裸 id → croli/gpt-6-luna 直接查不到）且 include_usage 丢失。
    body = rewriteJsonBodyPreservingShape(body, [stripModelPrefix("croli"), ...(includeUsage ? [ensureStreamUsage()] : [])])
  }
  // 0.1.10：GET/HEAD 的 Request 无 body 时 clone().text() 给 ""，原样传 fetch 会被
  // undici/Bun 拒（GET/HEAD cannot have body）→ 503。空串 body 归一 undefined。
  // 0.1.41：空字节体（new Uint8Array()）同理由 fetch 拒，一并归一。
  if (body === "" || isEmptyByteBody(body)) body = undefined

  const method = init?.method ?? request?.method ?? "POST"
  try {
    Object.assign(headers, deviceHeadersOrEmpty({ sk: key, method, url, body: body ?? null, identity: deviceIdentity }))
  } catch (error) {
    return errorResponse("Croli 设备签名准备失败，请检查本机客户端凭据后重试", 400, CODES.invalidRequest)
  }

  try {
    assertGuardAllowed(auth)
  } catch (error) {
    return errorResponse(error.message, error.status || 429, error.code || CODES.rateLimited)
  }
  let slotTaken = false
  // C3/C5：宿主 signal 不带超时语义（甚至可能被吞），首字节阶段必须自备时钟：
  // 宿主取消 + headMs 合并进一个 controller；响应头到达后清定时器，流阶段交给 C4 空闲看门狗。
  const hostSignal = init?.signal ?? request?.signal ?? null
  const ctrl = new AbortController()
  const onHostAbort = () => ctrl.abort(hostSignal?.reason)
  // 0.1.13：错误响应归一后上游 body 不再需要——abort 真实 fetch signal 才真断上游
  // （tee 单分支 cancel 不停源；readBody 超时吞 {} 也不 cancel；不 abort 则返回后仍持续消费上游）。
  const discardUpstream = () => { try { ctrl.abort(new DOMException("Croli 响应已归一，断开上游", "AbortError")) } catch {} }
  // 0.1.13：透传原 Response 时保留宿主 abort→ctrl 链接到 body 终结（finally 不移除监听），
  // 否则宿主取消透传 body 下载时上游不断开（fetch 取消语义丢失）。监听 once 且信号按请求生命周期有界。
  let passthrough = false
  if (hostSignal) {
    if (hostSignal.aborted) ctrl.abort(hostSignal.reason)
    else hostSignal.addEventListener("abort", onHostAbort, { once: true })
  }
  const headTimer = setTimeout(() => ctrl.abort(new DOMException("Croli 首字节超时", "TimeoutError")), headMs)
  headTimer.unref?.()
  try {
    await takeChatSlot(auth, { signal: hostSignal })
    slotTaken = true
  } catch (error) {
    // 护栏止损（429 窗口/日预算/排队超时、403 封禁复检）保留原状态码：
    // 落进网络 catch 会被改写成 503，宿主把本地止损当上游故障去 failover/重试。
    clearTimeout(headTimer)
    hostSignal?.removeEventListener("abort", onHostAbort)
    return errorResponse(error.message, error.status || 429, error.code || CODES.rateLimited)
  }
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: ctrl.signal,
      redirect: "error",
    })
    clearTimeout(headTimer)
    // 0.1.15：SSE（流已建立）才即时记成功；非 SSE 200 推迟到业务信封校验通过后——
    // 否则 200 额度信封先 noteGuardSuccess 清退避再记失败，连续失败退避永不翻倍（恒 15s）。
    if (response.status === 429 || response.status >= 500 || response.status === 402) noteGuardFailure(auth, { status: response.status === 402 ? 429 : response.status })
    else if (response.ok && String(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) noteGuardSuccess(auth)
    if (response.status === 429) {
      const data = await readBody(response.clone(), { signal: hostSignal })
      // A3：文案必须命中网关 creditWords（余额/credit/balance），否则 429 被指数重试放大成挂死。
      const retryAfter = response.headers.get("retry-after")
      discardUpstream()
      return errorResponse(
        `Croli 上游限流：账号 credit/余额 配额或请求频率受限（rate_limited）。${errorText(data) || "请稍后重试"}`,
        429,
        CODES.rateLimited,
        retryAfter ? { retryAfter } : {},
      )
    }
    if (response.status === 402) {
      const data = await readBody(response.clone(), { signal: hostSignal })
      discardUpstream()
      // 0.1.15：402 的失败已在响应头阶段按 429 记过一次，这里不再双记账（单次 402 曾把退避直接推到 30s）。
      return errorResponse(
        `Croli 账号余额不足（credit balance 欠费）：${errorText(data) || "请充值后重试"}`,
        429,
        CODES.rateLimited,
        { retryAfter: 60, signIn: "kept" },
      )
    }
    if (response.status === 401) {
      const data = await readBody(response.clone(), { signal: hostSignal })
      const text = errorText(data)
      discardUpstream()
      // 模型级 401（无权/未开通）只搁置该模型，不能杀整账号。
      if (isModelUnserved(text) || /premium|not[_ -]?allowed|no[_ -]?permission|无权|未开通/i.test(text)) {
        return errorResponse(`Croli 该模型无权限或未开通：${text}`, 403, CODES.invalidRequest, { signIn: "kept" })
      }
      return errorResponse(`Croli 登录态已失效，请重新导入或重新登录：${text}`, 401, CODES.sessionExpired, { signIn: "expired" })
    }
    if (response.status === 403 || response.status === 404) {
      const data = await readBody(response.clone(), { signal: hostSignal })
      const text = errorText(data)
      // 0.1.18：封禁判定与 guard/isBanned 同口径（banned|封禁|被封）——旧英文窄正则只认
      // "User has been banned"/"user ...banned"，漏判 "Your account is banned"/中文封禁/裸 banned，
      // 封禁号 passthrough 403 不置 banned，后续请求继续试探上游（破坏合规护栏核心目的）。
      if (isBanned(response.status, data)) {
        markGuardBanned(auth)
        discardUpstream()
        return errorResponse(
          "该 Croli 账号在网关侧被封禁（User has been banned），模型调用被拒绝；积分仍在账户里。请通过 Croli 官方条款页联系邮箱申诉；继续使用请改用官方客户端与合规账号。",
          403,
          CODES.invalidRequest,
        )
      }
      if (response.status === 403 && /device|signature|access_denied|x-croli/i.test(text)) {
        discardUpstream()
        return errorResponse(`Croli 设备签名校验未通过：${text}`, 403, CODES.invalidRequest, { signIn: "kept" })
      }
      if (isModelUnserved(text)) {
        discardUpstream()
        return errorResponse(`Croli 网关无可用渠道：${text}`, 404, CODES.modelNotFound)
      }
      passthrough = true
      return response
    }
    // A1：200 也可能是 JSON 错误信封（stream:true 请求尤甚）。非 SSE 必须解 body 归一，
    // 否则错误被当正文吞、provider test 假成功。
    const ctype = String(response.headers.get("content-type") ?? "").toLowerCase()
    if (response.ok && !ctype.includes("text/event-stream")) {
      // 0.1.12：非 SSE 200 的 body 阶段也要超时兜底——readBody 默认 30s 把超时吞成 {} 后原样放行，
      // 半死 body 挂死宿主 / 慢 body 丢折叠 / 慢错误信封假成功（fetchJson/requestJson 之外的第三条独立路径）。
      // 共享超时 signal：body 挂死/读失败抛出 → 504 并 cancel 上游，绝不 fall through 放行半死 body。
      const bodySignal = AbortSignal.timeout(bodyTimeoutMs)
      let data
      try {
        data = await readBody(response.clone(), { timeoutMs: bodyTimeoutMs + 1_000, signal: bodySignal })
      } catch (error) {
        if (hostSignal?.aborted) return errorResponse("请求已取消", 499, CODES.aborted)
        // 0.1.13：tee 单分支 cancel 不停源（clone 被 text() locked 时 cancel 挂起）——
        // 必须 abort 真实 fetch signal 才销毁 socket、error 两个 tee 分支。
        discardUpstream()
        return errorResponse(`Croli 网关响应体超时或读取失败：${error?.message ?? error}`, 504, CODES.upstreamTimeout)
      }
      if (hostSignal?.aborted) {
        discardUpstream()
        return errorResponse("请求已取消", 499, CODES.aborted)
      }
      const vendor = vendorErrorOf(data)
      if (vendor) {
        discardUpstream()
        // 200 + 业务错误不能算成功：清退避会让宿主无退避重打上游。
        if (!hostSignal?.aborted) noteGuardFailure(auth, { status: vendor.status, message: vendor.message })
        return errorResponse(
          `${vendor.status === 429 ? `Croli 账号 credit/余额 配额受限（余额不足或频率受限）：` : "Croli 上游返回业务错误："}${vendor.message}`,
          vendor.status,
          vendor.code,
          { retryAfter: vendor.retryAfter, signIn: vendor.signIn },
        )
      }
      // P1#3：调用方要流式，但上游忽略 stream 回了完整 JSON（合法 completion）。
      // 网关原样转发不转换 → AI SDK 只能读 data: 帧。必须转成 **chat.completion.chunk**
      // 序列（choices[].delta），不能直接塞 chat.completion（choices[].message），
      // 否则 AI SDK 读 delta 为空 → 空回复（link-assistant/formal-ai#604 同款坑）。
      let wantsStream = false
      // 0.1.43：与转发/上报同口径解码（jsonBodyTextOf 单一来源）。旧式 String(body) 对字节体
      // 给 "123,34,…" → JSON.parse 抛错吞掉 → wantsStream=false，同时跳过两道闸：
      // ① 非流式 200 缺 choices 的 502 形状闸（假绿 + noteGuardSuccess 清退避）；
      // ② chat.completion → chunk 折叠（AI SDK 读不到 delta → 空回复，P1#3 坑复发）。
      try { wantsStream = JSON.parse(jsonBodyTextOf(body) || "{}")?.stream === true } catch {}
      // 0.1.12 形状闸：要流式但上游非流式 body 缺有效 choices（{}/{_text}/漏判的错误信封）→ 502，
      // 不把空响应当正文放行（堵住慢错误信封假成功 / provider test 假绿）。
      if (wantsStream && (!data || typeof data !== "object" || !Array.isArray(data.choices))) {
        discardUpstream()
        if (!hostSignal?.aborted) noteGuardFailure(auth, { status: 502 })
        return errorResponse(`Croli 上游回非流式响应但缺少有效 choices：${errorText(data) || "空响应"}`, 502, CODES.upstreamError)
      }
      // 0.1.15：非 SSE 200 通过业务信封与形状闸后才算真成功，此时才清退避。
      if (!hostSignal?.aborted) noteGuardSuccess(auth)
      if (wantsStream && data && typeof data === "object" && Array.isArray(data.choices)) {
        // 0.1.10：按 choice.index 写帧（n>1 不再合并/覆盖 finish_reason）；保留 reasoning_content。
        const chunk = (delta, finishReason = null, index = 0) => `data: ${JSON.stringify({
          id: data.id,
          object: "chat.completion.chunk",
          created: data.created,
          model: data.model,
          choices: [{ index, delta, finish_reason: finishReason, logprobs: null }],
        })}\n\n`
        let sse = ""
        data.choices.forEach((choice, i) => {
          const index = choice?.index ?? i
          const msg = choice?.message ?? {}
          sse += chunk({ role: "assistant" }, null, index)
          const delta = {
            ...(msg.content != null ? { content: msg.content } : {}),
            ...(msg.reasoning_content != null ? { reasoning_content: msg.reasoning_content } : {}),
          }
          // 流式工具调用靠 index 累积分片；补全 index 再塞进 delta。
          if (Array.isArray(msg.tool_calls)) {
            delta.tool_calls = msg.tool_calls.map((tc, j) => ({ index: tc?.index ?? j, ...tc }))
          }
          if (Object.keys(delta).length) sse += chunk(delta, null, index)
          sse += chunk({}, choice?.finish_reason ?? "stop", index)
        })
        if (data.usage) sse += `data: ${JSON.stringify({ id: data.id, object: "chat.completion.chunk", created: data.created, model: data.model, choices: [], usage: data.usage })}\n\n`
        sse += "data: [DONE]\n\n"
        const headers = new Headers(response.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        headers.set("content-type", "text/event-stream; charset=utf-8")
        discardUpstream()
        return new Response(sse, { status: response.status, headers })
      }
    }
    // C4：SSE body 空闲看门狗——只有真实 data: 帧续期，keepalive 注释不续期；
    // 空闲到期断上游并补一条错误帧 + [DONE]，宿主不会在半死流上挂死。
    if (response.ok && ctype.includes("text/event-stream") && response.body) {
      const headers = new Headers(response.headers)
      headers.delete("content-length")
      headers.delete("content-encoding")
      return new Response(watchSseIdle(response.body, { idleMs, totalMs, hostSignal }), { status: response.status, headers })
    }
    passthrough = true
    return response
  } catch (error) {
    // 用户/宿主主动取消（signal.aborted）是 499，不是上游故障；
    // 否则网关会把取消当 504 去 failover/重试，制造无谓的上游压力。
    if (hostSignal?.aborted) {
      return errorResponse("请求已取消", 499, CODES.aborted)
    }
    // 0.1.13：本地头非法（undici invalid transfer-encoding/upgrade/keep-alive header）是请求问题，
    // 归 400 invalid_request，不误归 503 让宿主当上游故障 failover/重试。
    if (/invalid [a-z-]+ header/i.test(String(error?.message ?? ""))) {
      return errorResponse(`Croli 请求头非法：${error?.message ?? error}`, 400, CODES.invalidRequest)
    }
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError" || ctrl.signal.aborted
    return errorResponse(
      `Croli 网关${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  } finally {
    clearTimeout(headTimer)
    if (!passthrough) hostSignal?.removeEventListener("abort", onHostAbort)
    if (slotTaken) releaseChatSlot(auth)
  }
}
