// src/http.mjs —— 共享请求外壳：请求头 / 超时 / 错误出口 / 登录失效判定
//
// 与厂商无关的协议工具，所有出站请求都从这里拿 UA 和错误形状。

import { isModelUnserved } from "./status.mjs"

export const CODES = Object.freeze({
  signInRequired: "sign_in_required", // 401 没凭据 / 从未登录
  sessionExpired: "session_expired", // 401 凭据失效
  invalidRequest: "invalid_request", // 400 参数不合法
  modelNotFound: "model_not_found", // 404 只搁置这个模型
  concurrencyConflict: "concurrency_conflict", // 409
  rateLimited: "rate_limited", // 429
  aborted: "aborted", // 499 用户/宿主主动取消（不是上游故障，不能触发 failover）
  upstreamUnavailable: "upstream_unavailable", // 503 上游 5xx
  upstreamTimeout: "upstream_timeout", // 504 超时
  streamIdle: "stream_idle_timeout", // 504 SSE body 空闲看门狗（C4）
  upstreamError: "upstream_error", // 502 默认桶
  internalError: "internal_error", // 502 插件自身 bug
})

// 官方网页客户端的 UA。绝不能是 `<包名>/<版本号>`：上游按该形态识别第三方客户端，
// 回 403「网络繁忙」。插件不显式设置时宿主会透传 `magpie/<版本>`，同样命中。
export const OFFICIAL_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"

// 0.1.46：错误工厂单一来源。此前 croli.mjs / croli-account.mjs / guard.mjs 各自私藏一份
// 同款 `function fail`（三份重复，其中 account 版多一个 extra 形参）。这里收敛为超集签名
// （extra 默认 {}，对原来三参调用完全等价），三处改为导入，删掉重复定义。
export function fail(message, status, code, extra = {}) {
  return Object.assign(new Error(String(message)), { status, code, ...extra })
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

export function errorResponse(message, status, code, extra = {}) {
  const text = String(message ?? "").trim() || "上游没有返回内容"
  const { signIn, retryAfter, ...headers } = extra
  const out = { ...headers }
  if (signIn) out["x-magpie-sign-in"] = signIn
  // O9：所有 429 出口恒带 Retry-After，避免宿主按各自默认退避二次撞限流。
  if (Number(status) === 429) {
    const n = Number(retryAfter)
    out["retry-after"] = String(Number.isFinite(n) && n > 0 ? Math.min(60, Math.max(1, Math.floor(n))) : 60)
  } else if (retryAfter) out["retry-after"] = String(retryAfter)
  return jsonResponse({ error: { message: text, type: code, code, status } }, status, out)
}

export async function readBody(response, { timeoutMs = 30_000, signal } = {}) {
  let timer
  let onAbort
  try {
    // 0.1.7：头到 body 挂死不得让 forwardRequest 永久 pending（headTimer 只罩首字节）；
    // 超时归一 {} 交下游形状校验抛有形状错误；宿主 abort 则抛 reason 走 499。
    // 0.1.13：race 由超时/abort 先结算后，text() 承诺仍挂起——调用方随后 abort 上游 ctrl
    // 会让它拒绝且无人接（unhandled rejection）。预挂 noop catch 兜底，不影响 race 语义。
    const textPromise = response.text()
    textPromise.catch(() => {})
    const text = await Promise.race([
      textPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("readBody timeout")), timeoutMs)
        timer.unref?.()
        if (signal) {
          const abortReason = () => signal.reason ?? new DOMException("Aborted", "AbortError")
          if (signal.aborted) reject(abortReason())
          else {
            onAbort = () => reject(abortReason())
            signal.addEventListener("abort", onAbort, { once: true })
          }
        }
      }),
    ])
    if (!text) return {}
    try {
      const parsed = JSON.parse(text)
      // B2：字面量 null / 非对象（数字/字符串/布尔）归一为 {_text}，
      // 否则下游 data.balance 对 null 抛无形状 TypeError。
      if (parsed === null || typeof parsed !== "object") return { _text: text }
      return parsed
    } catch {
      return { _text: text }
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return {}
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

export function errorText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body.slice(0, 400)
  const parts = []
  for (const key of ["errmsg", "message", "msg", "error_description", "error", "detail", "code"]) {
    const v = body[key]
    if (v == null || v === "") continue
    // 0.1.8：OpenAI 标准信封 {error:{message}} 解包内层文案，不把裸 JSON 塞给用户。
    if (key === "error" && typeof v === "object") {
      const inner = v.message ?? v.error_description ?? v.msg
      if (inner != null && inner !== "") {
        parts.push(String(inner))
        continue
      }
    }
    parts.push(typeof v === "object" ? JSON.stringify(v).slice(0, 300) : String(v))
  }
  if (!parts.length && body._text) {
    // 0.1.14：先截断再正则——6MB HTML 错误页曾让全文正则阻塞事件循环 117ms。
    parts.push(String(body._text).slice(0, 2048).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300))
  }
  return parts.join(" · ").slice(0, 400)
}

/**
 * 上游 403 是否明确封禁。封禁态下停止一切账户侧自动请求，只提示申诉/换合规账号，
 * 不做任何绕过。
 */
export function isBanned(status, body) {
  if (Number(status) !== 403) return false
  return /banned|封禁|被封/.test(errorText(body).toLowerCase())
}

/**
 * 判断上游 401/403 是否明确表示登录失效。
 * 用精确业务码/明确文案，不用泛化 token|key 正则——"model requires premium token"
 * 是模型级错误，误判会杀掉整个账号（skill 铁律 7）。
 */
export function isLoginBroken(status, body) {
  const text = errorText(body).toLowerCase()
  const code = String(body?.error?.code ?? body?.code ?? "").toLowerCase()
  if (Number(status) === 401) {
    if (isModelUnserved(text) || /premium|not[_ -]?allowed|no[_ -]?permission|无权|未开通/.test(text)) return false
    if (["unauthenticated", "invalid_api_key", "session_expired", "sign_in_required", "invalid_token"].includes(code)) return true
    return /invalid token|unauthenticated|not logged in|sign[_ ]?in required|session expired|登录已失效|未登录|请重新登录/.test(text)
  }
  if (Number(status) === 403) return /not_logged_in|login|session|csrf|登录|未登录/.test(text)
  return false
}
