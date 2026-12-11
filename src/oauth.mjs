// src/oauth.mjs —— Clerk OAuth（PKCE S256 + 127.0.0.1 loopback）
//
// 与官方桌面客户端同款公共客户端；浏览器由宿主用系统默认程序打开。
// 回调只接受本机 loopback、校验 state；超时/取消都能收尾。

import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

import { CLERK_CLIENT_ID, CLERK_ISSUER } from "./context.mjs"
import { CODES, OFFICIAL_UA } from "./http.mjs"
import { positiveBounded } from "./numeric.mjs"

// 0.1.44：expires_in 走 numeric 单一来源闸门（0<x≤10年）。旧式 Number()+isFinite
// 放行 true→1（1 秒 TTL → 续期风暴烧掉一次性 refresh_token）与 [3600]→3600。
const TEN_YEARS_S = 315_360_000
const expiresInOf = (data) => positiveBounded(data?.expires_in, { max: TEN_YEARS_S, fallback: 0 })

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url")
}

// 0.1.12：轮换出的 refresh_token 必须定型——空/空白视同未轮换回退入参（一次性 token 已消耗，
// 保留旧值至少不毁形状）；非字符串垃圾抛有形状错误。否则 "" 让宿主 refresh 钩子返回 undefined
// 永久失去自愈，"[object Object]" 下次轮换发给上游 invalid_grant（一次坏形状响应即永久掉登录）。
function cleanRefreshToken(value, fallback) {
  if (value == null) return fallback
  if (typeof value !== "string") throw new Error("Clerk 响应 refresh_token 形状非法（非字符串）")
  const trimmed = value.trim()
  return trimmed ? trimmed : fallback
}

export function generatePkce() {
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  return { verifier, challenge }
}

export function randomState() {
  return base64url(randomBytes(24))
}

export function decodeJwt(token) {
  try {
    const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    const payload = JSON.parse(Buffer.from(part, "base64").toString("utf8"))
    return { payload }
  } catch {
    return { payload: {} }
  }
}

export function buildOAuthUrl({ redirectUri, challenge, state, clientId = CLERK_CLIENT_ID }) {
  const url = new URL(`${CLERK_ISSUER}/oauth/authorize`)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", clientId)
  url.searchParams.set("redirect_uri", redirectUri)
  url.searchParams.set("scope", "profile email offline_access")
  url.searchParams.set("code_challenge", challenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("state", state)
  return url.toString()
}

async function tokenRequest(form, { fetchImpl = fetch } = {}) {
  // 0.1.13：错误必须带 status/code——裸 Error 宿主无法分类（invalid_grant 被当普通故障反复重试，
  // 网络错误与凭据死亡混为一谈）。凭据死亡（invalid_grant 等）归 401 signInRequired，网络归 503/504。
  let response
  try {
    response = await fetchImpl(`${CLERK_ISSUER}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": OFFICIAL_UA },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    throw Object.assign(
      new Error(`Clerk OAuth token ${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`),
      { status: timeout ? 504 : 503, code: timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable },
    )
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const err = String(data?.error ?? "")
    const dead = response.status === 401 || /invalid_grant|invalid_client|unauthorized_client|expired|revoked/i.test(err)
    throw Object.assign(
      new Error(data?.error_description || data?.error || `Clerk OAuth token 返回 HTTP ${response.status}`),
      { status: dead ? 401 : response.status, code: dead ? CODES.signInRequired : CODES.upstreamError },
    )
  }
  return data
}

export async function exchangeOAuthCode({ code, redirectUri, verifier, clientId = CLERK_CLIENT_ID, fetchImpl = fetch }) {
  const data = await tokenRequest({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  }, { fetchImpl })
  const accessToken = String(data?.access_token ?? "")
  const refreshToken = cleanRefreshToken(data?.refresh_token, "")
  const expiresIn = expiresInOf(data)
  if (!accessToken || expiresIn <= 0) {
    // 0.1.20：坏形状 200 也带 status/code（与本模块 tokenRequest「错误必须带 status/code」约定一致）。
    throw Object.assign(new Error("Clerk OAuth 响应缺少 access_token 或有效 expires_in（0<x≤10年）"), { status: 502, code: CODES.upstreamError })
  }
  return { accessToken, refreshToken, expiresIn }
}

export async function refreshOAuthToken(refreshToken, { fetchImpl = fetch } = {}) {
  const data = await tokenRequest({
    grant_type: "refresh_token",
    client_id: CLERK_CLIENT_ID,
    refresh_token: refreshToken,
  }, { fetchImpl })
  const accessToken = String(data?.access_token ?? "")
  const expiresIn = expiresInOf(data)
  if (!accessToken || expiresIn <= 0) {
    // 0.1.20：坏形状 200 带 status/code，并附上已轮换的 refresh_token——一次性 token 已被上游消耗，
    // 调用方（refreshAccount）据此尽力写回磁盘血缘自愈（与 0.1.13 无 sub 分支同款止损）。
    throw Object.assign(new Error("Clerk 续期响应缺少 access_token 或有效 expires_in（0<x≤10年）"), {
      status: 502,
      code: CODES.upstreamError,
      rotatedRefresh: cleanRefreshToken(data?.refresh_token, refreshToken),
    })
  }
  return {
    accessToken,
    refreshToken: cleanRefreshToken(data?.refresh_token, refreshToken),
    expiresIn,
  }
}

/**
 * 起一个一次性 loopback 回调，返回 { redirectUri, wait(), close() }。
 * wait() 成功解析出 { code, state }；超时/取消抛错；close() 幂等。
 */
export async function startLoopback({ state, path = "/callback", timeoutMs = 5 * 60_000, signal } = {}) {
  // 预取消：根本不起 listen，避免句柄滞留（0.1.6 D3）。
  if (signal?.aborted) throw new Error("登录已取消")
  const server = createServer()
  let settle
  let finished = false
  let timer
  let finish
  let doneReject
  let readyReject
  const onAbort = () => finish?.(doneReject, new Error("登录已取消"))
  const done = new Promise((resolve, reject) => {
    doneReject = reject
    finish = (fn, value) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      // 0.1.12：listen 窗口内被取消时 'listening' 被 server.close 抑制且无 'error'，
      // ready 永不 settle → startLoopback 的 await ready 永久挂起。finish 同步 reject ready。
      if (value instanceof Error) readyReject?.(value)
      fn(value)
      server.close(() => {})
    }
    timer = setTimeout(() => finish(reject, new Error("登录超时：等待浏览器回调超过 5 分钟")), timeoutMs)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
    // signal 在 startLoopback 之前就已 aborted：上面已直接 throw，这里兜底 setup 期间取消。
    if (signal?.aborted) finish(reject, new Error("登录已取消"))
    server.on("request", (req, res) => {
      // 0.1.10：畸形请求目标（如 "//["）让 new URL 同步抛 → uncaughtException 崩宿主；
      // 包 try/catch 回 400 并 destroy 连接，不留挂死 socket。
      let url
      try {
        url = new URL(req.url, "http://127.0.0.1")
      } catch {
        try { res.writeHead(400).end("bad request") } catch {}
        req.destroy()
        return
      }
      if (url.pathname !== path) {
        res.writeHead(404).end("not found")
        return
      }
      const returned = url.searchParams.get("state") ?? ""
      const error = url.searchParams.get("error")
      // 0.1.7：error 回调同样先验 state——本机任意进程不得无 state 中止进行中的登录；
      // error_description 截 200 字符，防超长文本反射进宿主失败文案。
      if (error && returned === state) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end("<h2>登录未完成</h2><p>请回到 Magpie 查看错误后重试。</p>")
        finish(reject, new Error(String(url.searchParams.get("error_description") || error).slice(0, 200)))
        return
      }
      const code = url.searchParams.get("code") ?? ""
      if (!code || returned !== state) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end("<h2>回调校验失败</h2><p>state 不匹配，请重新登录。</p>")
        return
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
        "<!doctype html><meta charset=\"utf-8\"><title>Croli</title><h2>登录回调已收到</h2><p>可以关闭此页面并返回 Magpie。</p>",
      )
      finish(resolve, { code, state: returned })
    })
  })
  // D1：登录被放弃（宿主不调 wait）时超时/错误的 reject 不得变成 unhandledRejection 崩进程；
  // wait() 返回同一个 promise，真实调用者仍会拿到错误。
  done.catch(() => {})
  const ready = new Promise((resolve, reject) => {
    readyReject = reject
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      settle = server.address().port
      resolve()
    })
  })
  try {
    await ready
  } catch (error) {
    // D2：listen 失败（占用/防火墙）要清定时器、settle done、关 server，不留 5 分钟尾巴。
    finish?.(doneReject, error)
    throw error
  }
  return {
    redirectUri: `http://127.0.0.1:${settle}${path}`,
    wait: () => done,
    // 0.1.10：close() 必须 settle done + 清定时器 + 摘 abort 监听器（finish 幂等），
    // 否则宿主先 close 再 callback 会挂到 5min 超时、signal 监听器残留。
    close: () => finish?.(doneReject, new Error("登录已取消")),
  }
}

/** 准备一次完整登录：返回 { url, redirectUri, complete(), close() }。 */
export async function beginOAuth({ timeoutMs = 5 * 60_000, signal } = {}) {
  const { verifier, challenge } = generatePkce()
  const state = randomState()
  const loopback = await startLoopback({ state, timeoutMs, signal })
  const redirectUri = loopback.redirectUri
  return {
    url: buildOAuthUrl({ redirectUri, challenge, state }),
    redirectUri,
    async complete({ fetchImpl = fetch } = {}) {
      try {
        const callback = await loopback.wait()
        const token = await exchangeOAuthCode({ code: callback.code, redirectUri, verifier, fetchImpl })
        const decoded = decodeJwt(token.accessToken)
        return { ...token, payload: decoded.payload }
      } finally {
        loopback.close()
      }
    },
    close: () => loopback.close(),
  }
}
