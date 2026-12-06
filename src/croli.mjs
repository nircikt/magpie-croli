// src/croli.mjs —— Croli 网关适配
//
// 运行时只用已保存的网关 Key（csk_）发请求，不依赖官方客户端进程。
// 设备签名来自本机凭据；读不到时降级为不签名请求，让上游自己判断
// （而不是在本地编一个错误、让用户误以为插件坏了）。

import { deviceSignHeaders } from "./device-sign.mjs"
import { accountJwtOf, rawCredentialOf } from "./credential.mjs"
import { CODES, OFFICIAL_UA, errorResponse, errorText, readBody } from "./http.mjs"
import { ensureStreamUsage, rewriteJsonBody, stripModelPrefix } from "./request-rewrite.mjs"
import { isModelUnserved } from "./status.mjs"
import { BASE, MODEL_SPECS, RELAY_SEARCH, isUsableModel } from "./context.mjs"
import { readDesktopAuth } from "./desktop-import.mjs"

export { BASE }

export const CREDITS_BALANCE = `${"https://ds.croli.net/credits"}/v1/account/balance`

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

async function fetchJson(url, { key, fetchImpl = fetch, timeoutMs = 30_000, method = "GET", body, extraHeaders = {} } = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { ...authHeaders(key, body !== undefined), ...extraHeaders },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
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
  const data = await readBody(response)
  if (!response.ok) {
    const message = errorText(data) || `Croli 接口返回 HTTP ${response.status}`
    throw fail(message, response.status, data?.error?.code || data?.code || (response.status === 401 ? CODES.sessionExpired : CODES.upstreamError))
  }
  return data
}

export async function fetchLiveModels(auth, { fetchImpl = fetch, deviceIdentity } = {}) {
  const key = assertKey(auth)
  const url = `${BASE}/models`
  const data = await fetchJson(url, {
    key,
    fetchImpl,
    extraHeaders: deviceHeadersOrEmpty({ sk: key, method: "GET", url, body: null, identity: deviceIdentity }),
  })
  if (!Array.isArray(data.data)) throw fail("Croli /models 缺少 data 数组", 502, CODES.upstreamError)
  const present = new Set(data.data.map((row) => row?.id).filter(Boolean))
  return MODEL_SPECS.filter((spec) => present.has(spec.id) && isUsableModel(spec.id)).map((spec) => ({ id: spec.id, name: spec.name }))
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
    .filter((item) => item.key && item.endpoint === BASE && item.usable > 0)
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
  const exchanged = await exchangeRelayKey(document.access_token, { fetchImpl })
  const payload = jwtPayload(String(document.access_token ?? ""))
  const expiresAt = Number(document.expires_at) > 0 ? Number(document.expires_at) * 1000 : Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0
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
export async function fetchCredits(auth, { fetchImpl = fetch, now = Date.now } = {}) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const jwt = cleanSecret(metadata.croliAccessToken)
  if (!jwt) throw fail("API Key 模式不读取客户端额度；模型调用不受影响", 400, CODES.invalidRequest)
  const expiresAt = Date.parse(metadata.croliExpiresAt || "")
  if (Number.isFinite(expiresAt) && expiresAt <= now()) {
    throw fail("额度查询会话已过期；保存的 API Key 仍可继续调用", 401, CODES.sessionExpired)
  }
  const data = await fetchJson(CREDITS_BALANCE, { key: jwt, fetchImpl })
  const balance = Number(data.balance)
  if (!Number.isFinite(balance)) throw fail("额度接口缺少有效 balance", 502, CODES.upstreamError)
  const trial = data.trial && typeof data.trial === "object" ? data.trial : null
  return {
    balance,
    trial: trial?.active === true
      ? {
          dailyLimit: Number(trial.dailyLimitCredits),
          used: Number(trial.usedCredits),
          remaining: Number(trial.remainingCredits),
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

/**
 * OpenAI 兼容请求直通：只改鉴权、模型前缀与 stream usage，
 * messages / system / tools 保持原样；Response 原样交回，不读流。
 */
export async function forwardRequest(input, init, auth, { fetchImpl = fetch, includeUsage = true, deviceIdentity } = {}) {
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
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase()
    if (["authorization", "x-api-key", "x-goog-api-key", "host", "content-length", "content-encoding", "user-agent"].includes(lower)) continue
    if (lower.startsWith("x-croli-device-") || ["x-croli-timestamp", "x-croli-nonce", "x-croli-signature"].includes(lower)) continue
    headers[name] = value
  }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) headers["content-type"] = "application/json"

  let body = init?.body
  if (body === undefined && request) body = await request.clone().text()
  if (typeof body === "string") {
    body = rewriteJsonBody(body, [stripModelPrefix("croli"), ...(includeUsage ? [ensureStreamUsage] : [])])
  }

  const method = init?.method ?? request?.method ?? "POST"
  try {
    Object.assign(headers, deviceHeadersOrEmpty({ sk: key, method, url, body: body ?? null, identity: deviceIdentity }))
  } catch (error) {
    return errorResponse(error?.message ?? String(error), 400, CODES.invalidRequest)
  }

  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: init?.signal ?? request?.signal ?? AbortSignal.timeout(300_000),
      redirect: "error",
    })
    if (response.status === 403 || response.status === 404) {
      const data = await readBody(response.clone())
      const text = errorText(data)
      if (response.status === 403 && /has been banned|user .*banned/i.test(text)) {
        return errorResponse(
          "该 Croli 账号在网关侧被封禁（User has been banned），模型调用被拒绝；积分仍在账户里。换一个 Croli 账号登录即可继续使用。",
          403,
          CODES.invalidRequest,
        )
      }
      if (response.status === 403 && /device|signature|access_denied|x-croli/i.test(text)) {
        return errorResponse(`Croli 设备签名校验未通过：${text}`, 403, CODES.invalidRequest)
      }
      if (isModelUnserved(text)) {
        return errorResponse(`Croli 网关无可用渠道：${text}`, 404, CODES.modelNotFound)
      }
      return response
    }
    return response
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    return errorResponse(
      `Croli 网关${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }
}
