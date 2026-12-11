// magpie-croli-plus —— Croli 供应商插件
//
// 这个文件只做装配：钩子实现在 src/ 里。
//
//   ① config          src/context.mjs     声明 provider + 静态模型表
//   ② auth.options    index.mjs           开关（自动签到 / 回传用量）
//   ③ auth.loader     src/croli.mjs       出站 fetch：设备签名 + 请求直通
//   ④ auth.usage      index.mjs           积分余额 / 今日免费额度 / 邀请
//   ⑤ auth.checkin    src/croli-account.mjs 每日签到 + 每日首聊结算
//   ⑥ auth.action     index.mjs           卡片上的「立即签到」按钮
//   ⑦ provider.models src/croli.mjs       动态目录 + 静态兜底
//
// ⚠ 入口只导出 CroliPlusPlugin 与 _internal。多导出一个函数，magpie 会把它当成第二个插件。

import { readFileSync } from "node:fs"
import { PROVIDER, MODEL_SPECS, staticModels, WEBSITE } from "./src/context.mjs"
import {
  BASE,
  CREDITS_BALANCE,
  exchangeRelayKey,
  fetchCredits,
  fetchLiveModels,
  forwardRequest,
  gatewayKeyOf,
  importDesktopKey,
} from "./src/croli.mjs"
import {
  checkinToday,
  ensureInvite,
  isAccountSessionRejected,
  recordDailyConversation,
  refreshAccount,
  withAccountSessionRecovery,
} from "./src/croli-account.mjs"
import { beginOAuth } from "./src/oauth.mjs"
import { resolveAccountLabel } from "./src/account-name.mjs"
import { accountJwtOf, credentialKindOf, fingerprint, uidOf } from "./src/credential.mjs"
import { createRefreshLock } from "./src/refresh-lock.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { usage, usageWindow } from "./src/quota.mjs"
import { takeSseLines } from "./src/sse-lines.mjs"
import { jsonBodyTextOf, stripModelPrefix } from "./src/request-rewrite.mjs"
import { CODES, OFFICIAL_UA, isBanned } from "./src/http.mjs"

const PROVIDER_NAME = "croli"
// 动态目录缓存：成功回放 10 分钟、失败 30 秒内不再打上游（宿主每次展开列表都会问一次）。
const catalogLock = createRefreshLock({ replayMs: 10 * 60_000 })
const catalogFailAt = new Map()
// icon 单一来源：package.json 的 magpie.icon（0.1.4 起为官网 alligator-mark.png）。
// auth.icon 优先级高于 magpie.icon，硬编码旧 SVG 会把官网图标盖掉。
let ICON = ""
try {
  ICON = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie?.icon ?? ""
} catch {
  ICON = "" // package.json 不随迁（宿主 bundle 场景）时降级无图标，不拖死整个插件加载。
}

function makeAuthResult({ access, refresh, expires, metadata, uid }) {
  // 铁律：凭据放顶层 key（不是 access），type:"success" 最后写防被展开覆盖。
  return {
    key: access,
    refresh: refresh || "",
    expires,
    accountId: resolveAccountLabel(metadata),
    uid,
    metadata,
    type: "success",
  }
}

/** 在后台读完 clone 的流，读完后再执行回调（不碰原 Response）。宿主取消则停读并断上游，不上报。 */
function trackConversation(response, onDone, signal) {
  try {
    const clone = response.clone()
    const reader = clone.body?.getReader?.()
    if (!reader) {
      // 0.1.8：null body 无真实对话内容；宿主已取消更不上报。
      return response
    }
    ;(async () => {
      let cancelled = false
      // 0.1.8：零内容失败流（看门狗补的错误帧/连接重置）＝无真实对话，不得合成首聊事件＋领奖。
      // 0.1.10：只有真实生成内容才计——role-only/usage-only/finish-only/错误帧不算（合规：反刷量）。
      let sawContent = false
      let pending = ""
      let nonSseText = ""
      const decoder = new TextDecoder()
      const isSse = String(response.headers?.get?.("content-type") ?? "").includes("text/event-stream")
      const hasContent = (frame) => {
        if (!frame || typeof frame !== "object" || frame.error) return false
        const choices = Array.isArray(frame.choices) ? frame.choices : []
        for (const c of choices) {
          const d = c?.delta ?? c?.message ?? {}
          if (typeof d.content === "string" && d.content.length) return true
          if (Array.isArray(d.content) && d.content.length) return true
          if (typeof d.reasoning_content === "string" && d.reasoning_content.length) return true
          if (Array.isArray(d.tool_calls) && d.tool_calls.length) return true
        }
        return false
      }
      const noteLine = (line) => {
        if (!line.startsWith("data:")) return
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") return
        try { if (hasContent(JSON.parse(payload))) sawContent = true } catch {}
      }
      const note = (text) => {
        // 0.1.40：SSE 行结束符有 CRLF / CR / LF 三种（WHATWG 规范）。旧式只按 "\n" 切，
        // 裸 CR 流切不出完整行，EOF 时整段多帧缓冲被当一行 JSON.parse 失败 → 首聊上报静默丢失。
        const { lines, rest } = takeSseLines(pending + text)
        pending = rest
        for (const line of lines) noteLine(line)
      }
      const onAbort = () => {
        cancelled = true
        reader.cancel().catch(() => {})
      }
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
      try {
        for (;;) {
          if (cancelled) break
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            const text = decoder.decode(value, { stream: true })
            if (isSse) note(text)
            else nonSseText += text
          }
        }
      } catch {}
      // 0.1.10：EOF 收尾——SSE 末帧无尾换行也要判；非 SSE 仅 chat.completion 且含真实内容才计。
      if (isSse) {
        if (pending.trim()) noteLine(pending.replace(/\r$/, ""))
      } else if (nonSseText) {
        try {
          const frame = JSON.parse(nonSseText)
          if (frame?.object === "chat.completion" && hasContent(frame)) sawContent = true
        } catch {}
      }
      signal?.removeEventListener("abort", onAbort)
      // 宿主取消或零内容＝无真实对话，不合成首聊事件；clone cancel + 宿主 cancel 原分支 → tee 真断上游。
      if (cancelled || !sawContent) return
      try {
        await onDone()
      } catch {}
    })()
  } catch {}
  return response
}

export const CroliPlusPlugin = async (input = {}, options = {}) => {
  const usageCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 15_000 })
  const refreshLock = createRefreshLock()
  const checkinLock = createRefreshLock({ replayMs: 0 })
  const authErrorResult = (kind, error) => {
    const expired = isAccountSessionRejected(error)
    if (kind === "usage") {
      return {
        plan: "croli",
        windows: [],
        error: `账户信息读取失败：${String(error?.message ?? error)}；模型调用不受影响`,
        signIn: expired ? "expired" : "kept",
      }
    }
    if (kind === "checkin") {
      return { outcome: "failed", message: `签到失败：${String(error?.message ?? error)}`, signIn: expired ? "expired" : "kept" }
    }
    if (kind === "action") {
      return { message: `签到失败：${String(error?.message ?? error)}`, signIn: expired ? "expired" : "kept" }
    }
    return new Response(JSON.stringify({ error: { message: `账户信息读取失败：${String(error?.message ?? error)}`, type: CODES.signInRequired, code: CODES.signInRequired, status: 401 } }), {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8", "x-magpie-sign-in": expired ? "expired" : "kept" },
    })
  }
  const safeGetAuth = async (kind, getAuth) => {
    try {
      return { ok: true, value: await getAuth() }
    } catch (error) {
      return { ok: false, error }
    }
  }
  // 一次性 refresh_token 轮换后，宿主内存里仍是旧 token：按账号指纹回放最近一次续期结果。
  // 所有续期（含 withAccountSessionRecovery 内部触发的）都经 renewFor 记录。
  const recentRenewals = new Map()
  const RENEWAL_REPLAY_MS = 10 * 60_000
  const cardActions = input?.magpie?.cardActions === true
  // 0.1.10：宿主注入的 options.fetch 必须接线到所有出站（代理/网络栈由宿主固化）。
  // 未注入时留 undefined，让各函数默认参数在调用时解析全局 fetch（测试可在建插件后 mock globalThis.fetch）。
  const hostFetch = typeof options?.fetch === "function" ? options.fetch : undefined
  const option = (key, fallback) => {
    try {
      const value = input?.magpie?.option?.(PROVIDER, key)
      return typeof value === "boolean" ? value : fallback
    } catch {
      return fallback
    }
  }

  const importDesktopResult = async () => {
    try {
      const imported = await importDesktopKey({ fetchImpl: hostFetch })
      return makeAuthResult({
        access: imported.key,
        refresh: imported.refreshToken,
        // 0.1.10：无真实 exp 时不臆造 +24h——那会让 C5 把刚轮换的新凭据判「更旧」而丢弃。
        // 0 表示未知过期，宿主按 refreshLead 尽快续期（有 refresh_token 即可自愈）。
        expires: imported.expiresAt || 0,
        uid: imported.uid,
        metadata: {
          ...imported.metadata,
          croliAccessToken: imported.metadata.croliAccessToken,
        },
      })
    } catch (error) {
      return { type: "failed", error: String(error?.message ?? error) }
    }
  }

  const browserLoginResult = async (flow) => {
    try {
      const token = await flow.complete({ fetchImpl: hostFetch })
      const exchanged = await importSessionFromToken(token)
      return makeAuthResult(exchanged)
    } catch (error) {
      return { type: "failed", error: `浏览器登录失败：${String(error?.message ?? error)}` }
    }
  }

  const startBrowserLogin = async () => {
    let flow
    try {
      flow = await beginOAuth({ timeoutMs: 5 * 60_000 })
    } catch (error) {
      return {
        url: WEBSITE,
        instructions: `无法准备浏览器登录：${String(error?.message ?? error)}`,
        method: "auto",
        opened: true,
        async callback() {
          return { type: "failed", error: String(error?.message ?? error) }
        },
      }
    }
    return {
      url: flow.url,
      instructions:
        "已交给 Magpie 用系统默认浏览器打开授权页。请完成 Google/GitHub 或邮箱验证码登录；" +
        "看到「登录回调已收到」后返回 Magpie。GitHub 若提示限流，请改用邮箱验证码或 Google。",
      method: "auto",
      opened: false,
      close: () => flow.close(),
      callback: () => browserLoginResult(flow),
    }
  }

  // 浏览器 OAuth 拿到的 Clerk 会话：换网关 Key，并保留账户 JWT 供签到 / 积分使用。
  const importSessionFromToken = async (token) => {
    const { accessToken, refreshToken, expiresIn, payload } = token
    const userId = String(payload?.sub ?? "")
    // 0.1.11：与桌面导入对齐——无 sub 的会话 JWT 造出的凭据缺 userId，refreshAccount 会硬拒，
    // 到期即死且无法自愈。换 Key 前先拒绝，让用户重新登录。
    if (!userId) throw Object.assign(new Error("Croli 登录态缺少账号标识（JWT sub），请重新登录"), { status: 401, code: CODES.sessionExpired })
    const expires = Date.now() + expiresIn * 1000
    const exchanged = await exchangeRelayKeyWith(accessToken)
    return {
      access: exchanged.key,
      refresh: refreshToken,
      expires,
      uid: userId,
      metadata: {
        kind: "croli-gateway-key",
        userId,
        email: String(payload?.email ?? payload?.primary_email_address ?? ""),
        croliAccessToken: accessToken,
        croliExpiresAt: new Date(expires).toISOString(),
      },
    }
  }

  const exchangeRelayKeyWith = (jwt) => exchangeRelayKey(jwt, { fetchImpl: hostFetch })

  const renewFor = async (auth) => {
    const fp = fingerprint(uidOf(auth) || auth?.refresh || "")
    const cached = recentRenewals.get(fp)
    // 回放前校验凭据还没过期：JWT TTL < 10min 或网关 key 在窗口内被外部轮换时，
    // 旧 value 已失效仍回放会让宿主 10min 内一直拿过期凭据、持续 401。
    const stillValid = cached?.value && cached.at <= Date.now() && (!cached.value.expires || Number(cached.value.expires) > Date.now())
      // 0.1.8（C5）：传入 auth 比回放更新时不回放，让真实续期跑起来。
      && (!auth?.expires || !cached.value.expires || Number(cached.value.expires) >= Number(auth.expires))
    if (cached && stillValid && Date.now() - cached.at < RENEWAL_REPLAY_MS) return cached.value
    const value = await refreshLock.run(`${PROVIDER}\n${uidOf(auth) || auth?.refresh}`, () => refreshAccount(auth, { fetchImpl: hostFetch }), { minExpires: auth?.expires })
    if (value?.refresh) {
      recentRenewals.set(fp, { value, at: Date.now() })
      // 长运行宿主：顺带清过期回放，Map 不随账号数×时间无界增长。
      const cutoff = Date.now() - RENEWAL_REPLAY_MS
      for (const [k, v] of recentRenewals) if (v.at > Date.now() || v.at < cutoff) recentRenewals.delete(k)
    }
    return value
  }

  const authUsage = async (auth) => {
    const usageKey = `${uidOf(auth) || "anon"}:${fingerprint(gatewayKeyOf(auth) || "")}`
    const actions = cardActions ? [{ id: "checkin-now", label: "立即签到" }] : undefined
    // 0.1.14：邀请链自带会话自愈（0.1.12 起），不再依赖 credits 的 recoveredAuth——
    // 与 credits 并行发起省 1 RTT；两条链的续期都经 renewFor 单飞，不会双消耗 refresh_token。
    const invitePromise = option("invite", false)
      ? withAccountSessionRecovery(auth, (current) => ensureInvite(current, { fetchImpl: hostFetch }), { renew: renewFor, fetchImpl: hostFetch }).then(
          (r) => ({ status: "fulfilled", value: r.value }),
          () => ({ status: "fulfilled", value: null }),
        )
      : Promise.resolve({ status: "fulfilled", value: null })
    let creditResult
    try {
      const value = await usageCache.read(usageKey, () =>
        withAccountSessionRecovery(auth, (current) => fetchCredits(current, { fetchImpl: hostFetch }), { renew: renewFor, fetchImpl: hostFetch }).then((r) => r.value),
      )
      creditResult = { status: "fulfilled", value }
    } catch (reason) {
      creditResult = { status: "rejected", reason }
    }
    const inviteResult = await invitePromise

    const windows = []
    if (creditResult.status === "fulfilled") {
      const value = creditResult.value
      const trial = value.trial
      if (trial && Number.isFinite(trial.used) && Number.isFinite(trial.dailyLimit) && trial.dailyLimit > 0) {
        try {
          windows.push(
            usageWindow({
              name: "今日免费额度",
              used: trial.used,
              limit: trial.dailyLimit,
              unit: "积分",
              resetsAt: trial.nextResetAt,
            }),
          )
        } catch {
          // B1：坏 resetsAt 等只丢这一个窗口，不杀整张额度卡（余额窗口保留）。
        }
      }
      windows.push(usageWindow({ name: "积分余额", balance: value.balance, unit: "积分", display: `余额 ${value.balance} 积分` }))
    }
    if (inviteResult.status === "fulfilled" && inviteResult.value) {
      const invite = inviteResult.value
      windows.push(
        usageWindow({
          name: `邀请链接 · 已完成 ${invite.completedCount} 人`,
          used: 0,
          aside: true,
          display: invite.url,
        }),
      )
    }
    if (creditResult.status === "fulfilled") {
      const value = creditResult.value
      return { plan: "croli", balance: `${value.balance} 积分`, windows, ...(actions ? { actions } : {}) }
    }
    const reason = creditResult.reason
    const rejected = isAccountSessionRejected(reason)
    // 0.1.21：与网关/护栏统一走 isBanned（须 403 + 封禁文案，读 data 信封）——
    // 旧纯文案正则把 502/503/429 里偶含「banned/封禁」字样的瞬态错误误显示成永久封禁申诉文案。
    const banned = isBanned(reason?.status, reason?.data ?? { message: reason?.message })
    const message = banned
      ? "⛔ 账号已被上游封禁（403 User has been banned）：模型调用与账户侧自动化均已停止；积分仍在账户里。请通过 Croli 官方条款页联系邮箱申诉，或使用官方客户端与合规账号"
      : rejected
      ? "账户会话已被上游拒绝；模型调用不受影响。重新导入一次可恢复积分与签到"
      : `${reason?.message ?? reason}；模型调用不受影响`
    if (windows.length > 0) {
      windows.push(usageWindow({ name: "提示", textOnly: true, display: message }))
      return { plan: "croli", windows, signIn: "kept", ...(actions ? { actions } : {}) }
    }
    return { plan: "croli", windows: [], error: message, signIn: "kept", ...(actions ? { actions } : {}) }
  }

  const doCheckin = async (auth, { manual = false } = {}) => {
    if (!accountJwtOf(auth)) {
      return { outcome: "ineligible", message: "纯 API Key 没有签到凭证；请用「从本机 Croli 客户端导入」或浏览器登录", signIn: "kept" }
    }
    if (!manual && !option("autoCheckin", false)) {
      return { outcome: "inactive", message: "自动签到已关闭", signIn: "kept" }
    }
    const key = `${uidOf(auth) || "anon"}:${fingerprint(gatewayKeyOf(auth) || "")}`
    return checkinLock.run(`${PROVIDER}\n${key}`, async () => {
      try {
        // 0.1.14：签到与邀请互不依赖，同时发起省 1 RTT（invite opt-in 时）；
        // 两条链各自包会话自愈，续期经 renewFor 单飞不会双消耗 refresh_token。invite 失败不影响签到结果。
        const invitePromise = option("invite", false)
          ? withAccountSessionRecovery(auth, (current) => ensureInvite(current, { fetchImpl: hostFetch }), { renew: renewFor, fetchImpl: hostFetch })
              .then((r) => r.value)
              .catch(() => null)
          : null
        const recovered = await withAccountSessionRecovery(auth, (current) => checkinToday(current, { fetchImpl: hostFetch }), { renew: renewFor, fetchImpl: hostFetch })
        const result = recovered.value
        usageCache.clear(key)
        if (invitePromise) {
          const invite = await invitePromise
          result.message = invite?.url ? `${result.message} · 邀请链接：${invite.url}` : `${result.message} · 邀请链接暂不可用`
        }
        return { ...result, signIn: "kept" }
      } catch (error) {
        const expired = isAccountSessionRejected(error)
        return {
          outcome: "failed",
          message: expired
            ? "账户会话已过期，签到未完成；请重新导入或登录一次。模型调用不受影响"
            : `签到失败：${String(error?.message ?? error).slice(0, 400)}`,
          signIn: expired ? "expired" : "kept",
        }
      }
    })
  }

  // J15：按当前凭据 TTL 动态计算提前刷新阈值（min(TTL/3, 40min)），短 TTL 令牌不再「永远该刷新」。
  const refreshLeadFor = (auth) => {
    const ttl = Number(auth?.expires ? auth.expires - Date.now() : 0)
    return Number.isFinite(ttl) && ttl > 0 ? Math.max(60_000, Math.min(ttl / 3, 40 * 60_000)) : 5 * 60_000
  }
  const authHook = {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: 2,
    refreshLead: refreshLeadFor({}),
    options: [
      {
        key: "autoCheckin",
        label: "自动签到（opt-in，默认关）",
        description: "每天自动签到。Croli 条款禁止机器人自动化，开启有封号风险；签到后不再合成首聊结算，首聊上报仅随真实对话且每天至多一次。",
        default: false,
        placement: "top",
      },
      {
        key: "includeUsage",
        label: "回传 Token 用量",
        description: "流式请求附加 include_usage；不改写消息、工具或系统提示词。",
        default: true,
        placement: "top",
      },
      {
        key: "invite",
        label: "显示邀请链接（opt-in，默认关）",
        description: "在额度卡片里显示当前账号的邀请链接与完成人数；开启后每 10 分钟至多读取一次。",
        default: false,
        placement: "top",
      },
    ],
    methods: [
      {
        type: "oauth",
        label: "从本机 Croli 客户端导入",
        async authorize() {
          return {
            url: WEBSITE,
            instructions: "读取一次本机登录态并换取网关 Key；不会打开浏览器，之后可脱离客户端使用。",
            method: "auto",
            opened: true,
            callback: importDesktopResult,
          }
        },
      },
      {
        type: "oauth",
        label: "用浏览器登录（Google / GitHub）",
        async authorize() {
          return await startBrowserLogin()
        },
      },
      {
        type: "api",
        label: "Croli 网关 API Key",
        placeholder: "csk_...",
      },
    ],
    async refresh(auth, provider) {
      // 落库可能是 type:"api" 且带 refresh（可移除形状），不能按 type 跳过续期。
      if (!auth?.refresh) return undefined
      try {
        const result = await renewFor(auth)
        if (result && typeof result === "object") {
          // 0.1.39：续期结果必须与登录/导入（makeAuthResult）同形状——refreshAccount 只回
          // {key,refresh,expires,metadata}，缺 uid 与 accountId。宿主用续期结果覆盖账号记录后，
          // 账号显示名（手机号打码/邮箱/昵称）与 uid 一起丢失，GUI 退回哈希名、按 uid 的缓存/护栏键漂移。
          const metadata = { ...(auth?.metadata ?? {}), ...(result.metadata ?? {}) }
          const patched = {
            ...result,
            metadata,
            uid: result.uid || auth?.uid || uidOf({ ...auth, metadata }) || "",
            accountId: resolveAccountLabel(metadata) || auth?.accountId || "",
          }
          if (provider && Number.isFinite(Number(patched.expires))) {
            // 0.1.36：单一来源 refreshLeadFor——旧内联式缺 ttl<=0 守卫：续期耗时超过令牌 TTL 时
            // (expires-now)/3 为负，Math.max(60_000, 负数) 落到 60s，宿主每 60s 反复续期，
            // 每次消耗一枚一次性 refresh_token（token churn）。refreshLeadFor 对 ttl<=0 回 5min 兜底。
            provider.refreshLead = refreshLeadFor(patched)
          }
          return patched
        }
        return result
      } catch (error) {
        // A5/A6：终局码标 expired 让宿主停止重试；5xx/网络瞬态保留旧令牌，交下次 refresh 再试。
        if (isAccountSessionRejected(error) || [400, 401, 403, 404, 409].includes(Number(error?.status))) {
          throw Object.assign(new Error(`Croli 登录态已失效，请重新导入：${String(error?.message ?? error)}`), { signIn: "expired", status: 401, code: CODES.sessionExpired })
        }
        return undefined
      }
    },
    async loader(getAuth) {
      const loaded = await safeGetAuth("loader", getAuth)
      if (!loaded.ok) return authErrorResult("loader", loaded.error)
      const auth0 = loaded.value
      const key = gatewayKeyOf(auth0)
      if (!key) return {}
      return {
        baseURL: BASE,
        apiKey: key,
        refreshLead: refreshLeadFor(auth0),
        headers: { "user-agent": OFFICIAL_UA },
        async fetch(fetchInput, init) {
          const freshLoaded = await safeGetAuth("loader", getAuth)
          if (!freshLoaded.ok) return authErrorResult("loader", freshLoaded.error)
          const fresh = freshLoaded.value
          const response = await forwardRequest(fetchInput, init, fresh, { includeUsage: option("includeUsage", true), fetchImpl: hostFetch })
          if (!option("autoCheckin", false) || !fresh?.metadata?.croliAccessToken) return response
          let model = ""
          try {
            // 0.1.8：宿主传 Request 对象（init.body 缺省）时也要解析出 model，clone 不扰动原 body。
            // 0.1.42：字节体与字符串体同口径解码（jsonBodyTextOf 单一来源）。旧式 JSON.parse(Uint8Array)
            // 被 String() 成 "123,34,…" 抛错吞掉 → model="" → 上报记成 "unknown"，真实模型名丢失。
            let bodyText = jsonBodyTextOf(init?.body)
            if (bodyText === null && fetchInput instanceof Request) bodyText = await fetchInput.clone().text()
            const parsed = JSON.parse(bodyText || "{}")
            // 0.1.42：上报口径与转发口径一致——剥掉 croli/ 前缀，否则上游按 "croli/gpt-6-luna"
            // 记账而实际调用用的是 "gpt-6-luna"，模型名对不上。复用转发路径同一个 mutator。
            stripModelPrefix(PROVIDER)(parsed)
            model = String(parsed?.model || "")
          } catch {}
          // 0.1.7：只钩成功响应——499/502 等失败请求无真实对话，不合成首聊事件。
          if (!response.ok) return response
          // 0.1.10：只有 /chat/completions 才是对话——模型目录 list/embeddings/音频等非对话响应
          // 不得合成首聊事件（旧实现任意 ok 非 SSE body 都计，GET /v1/models 也领奖）。
          let isChat = false
          try {
            // 0.1.37：与 croli.gatewayUrl 同口径——fetch 允许 URL 对象作 input。
            // 旧式对 URL 对象读 `.url`（undefined）→ new URL("") 抛错被吞 → isChat=false，
            // 请求正常转发但首聊上报静默丢失。字符串 / URL / Request /  Hosting 自定义对象都要归一。
            const u =
              typeof fetchInput === "string" || fetchInput instanceof URL
                ? String(fetchInput)
                : fetchInput instanceof Request
                  ? fetchInput.url
                  : String(fetchInput?.url ?? "")
            isChat = new URL(u).pathname.endsWith("/chat/completions")
          } catch {}
          if (!isChat) return response
          // 0.1.9：宿主用 Request 对象携带 signal（init 无 signal）时也要感知取消，
          // 否则取消后克隆流读完仍合成首聊事件。与 forwardRequest 的 hostSignal 归一化一致。
          const hostSignal = init?.signal ?? (fetchInput instanceof Request ? fetchInput.signal : null)
          // 0.1.12：首聊上报链也包会话自愈（与 checkin/usage/invite 对称）——JWT 过期但网关 Key 有效时，
          // 旧实现直调 recordDailyConversation 命中 /ops/home 401 不自愈 → 首聊奖励静默丢失 + 每聊一次 401。
          return trackConversation(response, () => withAccountSessionRecovery(fresh, (current) => recordDailyConversation(current, model, { fetchImpl: hostFetch }), { renew: renewFor, fetchImpl: hostFetch }).then((r) => r.value), hostSignal)
        },
      }
    },
    async usage(getAuth) {
      const loaded = await safeGetAuth("usage", getAuth)
      if (!loaded.ok) return authErrorResult("usage", loaded.error)
      const auth = loaded.value
      if (!auth || !gatewayKeyOf(auth)) return { error: "未登录", windows: [], plan: "croli", signIn: "kept" }
      if (!auth.metadata?.croliAccessToken) {
        return { error: "API Key 模式不读取客户端额度与邀请；模型调用不受影响", windows: [], plan: "croli", signIn: "kept" }
      }
      return authUsage(auth)
    },
    async checkin(getAuth) {
      const loaded = await safeGetAuth("checkin", getAuth)
      if (!loaded.ok) return authErrorResult("checkin", loaded.error)
      return doCheckin(loaded.value)
    },
  }

  if (cardActions) {
    authHook.action = async (getAuth, _provider, { id, signal } = {}) => {
      if (id !== "checkin-now") return { message: `未知操作：${String(id)}` }
      if (signal?.aborted) return { message: "请求已取消", signIn: "kept" }
      const loaded = await safeGetAuth("action", getAuth)
      if (!loaded.ok) return authErrorResult("action", loaded.error)
      const result = await doCheckin(loaded.value, { manual: true })
      return { message: result?.message ?? "已尝试签到", signIn: result?.signIn ?? "kept" }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        models: staticModels(),
      }
    },

    auth: authHook,

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const fallback = staticModels()
        const markFellBack = (out) => {
          Object.defineProperty(out, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
          return out
        }
        if (!gatewayKeyOf(auth)) return markFellBack(fallback)
        // 缓存键必须含网关 Key 指纹：同 uid 换 Key 重登后不能回放旧 Key 拉的目录。
        const ck = `${uidOf(auth) || "anon"}:${fingerprint(gatewayKeyOf(auth) || "")}`
        const failedAt = catalogFailAt.get(ck)
        if (failedAt && failedAt <= Date.now() && Date.now() - failedAt < 30_000) return markFellBack(fallback)
        try {
          const live = await catalogLock.run(ck, () => fetchLiveModels(auth, { fetchImpl: hostFetch }))
          catalogFailAt.delete(ck)
          // 0.1.15（O7）：空目录不当成功回放 10min——清锁回放 + 30s 失败负缓存，
          // 否则上游恢复后用户仍拿 10min 静态兜底（实测 31s 时 hits=1 仍 fellBack）。
          if (!live.length) {
            catalogLock.clear(ck)
            catalogFailAt.set(ck, Date.now())
            return markFellBack(fallback)
          }
          const out = {}
          for (const model of live) {
            // 0.1.45：第二道兜底——用 defineProperty 写自有数据属性，即使将来漏过某个
            // 危险键名也不会触发 Object.prototype 的 __proto__ accessor 改写目录原型。
            // 入口闸是 context.isSafeModelId（fetchLiveModels 已丢弃危险 id）。
            Object.defineProperty(out, model.id, {
              value: { ...fallback[model.id], ...model },
              enumerable: true,
              configurable: true,
              writable: true,
            })
          }
          return Object.keys(out).length > 0 ? out : markFellBack(fallback)
        } catch (error) {
          if (error?.status === 401) {
            // Key 失效也写短负缓存：宿主每次展开列表不再重复打上游 401，但状态仍标 expired。
            catalogFailAt.set(ck, Date.now())
            throw Object.assign(new Error("Croli 网关 API Key 已失效，请重新导入或更换"), { signIn: "expired" })
          }
          catalogFailAt.set(ck, Date.now())
          // 长运行宿主：顺带清过期失败标记，Map 不随账号数×时间无界增长。
          for (const [k, at] of catalogFailAt) if (at > Date.now() || Date.now() - at >= 30_000) catalogFailAt.delete(k)
          // 目录失败：交回静态表并显式标记 fellBack（宿主按失败 TTL 重取，不当权威目录）。
          return markFellBack(fallback)
        }
      },
    },

    "chat.headers": async () => {},
  }
}

export const _internal = {
  PROVIDER,
  BASE,
  CREDITS_BALANCE,
  MODELS: MODEL_SPECS,
  staticModels,
  credentialKindOf,
  uidOf,
  usageWindow,
  usage,
  catalogFailAt,
  catalogLock,
}
