// magpie-croli-plus —— Croli 供应商插件
//
// 这个文件只做装配：钩子实现在 src/ 里。
//
//   ① config          src/context.mjs     声明 provider + 静态模型表
//   ② auth.options    index.mjs           开关（自动签到 / 回传用量）
//   ③ auth.import     src/croli.mjs       一次性从本机客户端导入
//   ④ auth.loader     src/croli.mjs       出站 fetch：设备签名 + 请求直通
//   ⑤ auth.usage      index.mjs           积分余额 / 今日免费额度 / 邀请
//   ⑥ auth.checkin    src/croli-account.mjs 每日签到 + 每日首聊结算
//   ⑦ auth.action     index.mjs           卡片上的「立即签到」按钮
//   ⑧ provider.models src/croli.mjs       动态目录 + 静态兜底
//
// ⚠ 入口只导出 CroliPlusPlugin 与 _internal。多导出一个函数，magpie 会把它当成第二个插件。

import { PROVIDER, MODEL_SPECS, staticModels } from "./src/context.mjs"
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
import { accountJwtOf, credentialKindOf, uidOf } from "./src/credential.mjs"
import { createRefreshLock } from "./src/refresh-lock.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { usage, usageWindow } from "./src/quota.mjs"

const PROVIDER_NAME = "Croli"
const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 256'%3E%3Crect width='256' height='256' rx='56' fill='%230f766e'/%3E%3Ccircle cx='128' cy='128' r='72' fill='none' stroke='%23f0fdfa' stroke-width='20'/%3E%3Ccircle cx='128' cy='128' r='16' fill='%23f0fdfa'/%3E%3C/svg%3E"

function makeAuthResult({ access, refresh, expires, metadata, uid }) {
  return {
    type: "success",
    access,
    refresh: refresh || "",
    expires,
    accountId: resolveAccountLabel(metadata),
    uid,
    metadata,
  }
}

/** 在后台读完 clone 的流，读完后再执行回调（不碰原 Response）。 */
function trackConversation(response, onDone) {
  try {
    const clone = response.clone()
    const reader = clone.body?.getReader?.()
    if (!reader) {
      Promise.resolve().then(onDone).catch(() => {})
      return response
    }
    ;(async () => {
      try {
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
      } catch {}
      try {
        await onDone()
      } catch {}
    })()
  } catch {}
  return response
}

export const CroliPlusPlugin = async (input = {}, options = {}) => {
  const usageCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })
  const refreshLock = createRefreshLock()
  const checkinLock = createRefreshLock({ replayMs: 0 })
  const cardActions = input?.magpie?.cardActions === true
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
      const imported = await importDesktopKey()
      return makeAuthResult({
        access: imported.key,
        refresh: imported.refreshToken,
        expires: imported.expiresAt || Date.now() + 24 * 3600_000,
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
      const token = await flow.complete()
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
        url: "https://www.croli.net/",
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

  const exchangeRelayKeyWith = (jwt) => exchangeRelayKey(jwt)

  const renewFor = (auth) => refreshLock.run(`${PROVIDER}\n${uidOf(auth) || auth?.refresh}`, () => refreshAccount(auth))

  const authUsage = async (auth) => {
    const usageKey = uidOf(auth)
    const actions = cardActions ? [{ id: "checkin-now", label: "立即签到" }] : undefined
    const [creditResult, inviteResult] = await Promise.allSettled([
      usageCache.read(usageKey, () =>
        withAccountSessionRecovery(auth, (current) => fetchCredits(current), { renew: renewFor }).then((r) => r.value),
      ),
      option("invite", true) ? ensureInvite(auth).catch(() => null) : Promise.resolve(null),
    ])

    const windows = []
    if (creditResult.status === "fulfilled") {
      const value = creditResult.value
      const trial = value.trial
      if (trial && Number.isFinite(trial.used) && Number.isFinite(trial.dailyLimit) && trial.dailyLimit > 0) {
        windows.push(
          usageWindow({
            name: "今日免费额度",
            used: Math.round((trial.used / trial.dailyLimit) * 10000) / 100,
            amount: trial.used,
            limit: trial.dailyLimit,
            unit: "积分",
            resetsAt: trial.nextResetAt,
          }),
        )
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
      return { plan: "Croli", balance: `${value.balance} 积分`, windows, ...(actions ? { actions } : {}) }
    }
    const reason = creditResult.reason
    const rejected = isAccountSessionRejected(reason)
    const message = rejected
      ? "账户会话已被上游拒绝；模型调用不受影响。重新导入一次可恢复积分与签到"
      : `${reason?.message ?? reason}；模型调用不受影响`
    if (windows.length > 0) {
      windows.push(usageWindow({ name: "提示", textOnly: true, display: message }))
      return { plan: "Croli", windows, ...(actions ? { actions } : {}) }
    }
    return { plan: "Croli", windows: [], error: message, ...(actions ? { actions } : {}) }
  }

  const doCheckin = async (auth, { manual = false } = {}) => {
    if (!accountJwtOf(auth)) {
      return { outcome: "ineligible", message: "纯 API Key 没有签到凭证；请用「从本机 Croli 客户端导入」或浏览器登录" }
    }
    if (!manual && !option("autoCheckin", true)) {
      return { outcome: "inactive", message: "自动签到已关闭" }
    }
    const key = uidOf(auth)
    return checkinLock.run(`${PROVIDER}\n${key}`, async () => {
      try {
        const result = await withAccountSessionRecovery(auth, (current) => checkinToday(current), { renew: renewFor }).then((r) => r.value)
        usageCache.clear(key)
        // 每日首聊任务：用账户凭证上报事件，服务端自动发放。
        if (option("autoCheckin", true)) {
          try {
            const chat = await recordDailyConversation(auth, "croli-checkin")
            if (chat?.status === "claimed" && chat.credit > 0) {
              result.message = `${result.message} · 每日首次对话 +${chat.credit}`
            }
          } catch {
            // 首聊任务失败不影响签到结果。
          }
        }
        if (option("invite", true)) {
          try {
            const invite = await ensureInvite(auth)
            result.message = `${result.message} · 邀请链接：${invite.url}`
          } catch {
            result.message = `${result.message} · 邀请链接读取失败`
          }
        }
        return result
      } catch (error) {
        return { outcome: "failed", message: String(error?.message ?? error).slice(0, 400) }
      }
    })
  }

  const authHook = {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: 4,
    refreshLead: 6 * 3600_000,
    options: [
      {
        key: "autoCheckin",
        label: "自动签到与每日任务",
        description: "每天自动签到，签到后结算每日首聊任务；不伪造对话。",
        default: true,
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
        label: "显示邀请链接",
        description: "在额度卡片里显示当前账号的邀请链接与完成人数。",
        default: true,
        placement: "top",
      },
    ],
    methods: [
      {
        type: "oauth",
        label: "从本机 Croli 客户端导入",
        async authorize() {
          return {
            url: "https://www.croli.net/",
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
    async refresh(auth) {
      if (!auth || auth.type === "api" || !auth.refresh) return undefined
      return renewFor(auth)
    },
    async loader(getAuth) {
      const auth0 = await getAuth()
      const key = gatewayKeyOf(auth0)
      if (!key) return {}
      return {
        baseURL: BASE,
        apiKey: key,
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0" },
        async fetch(fetchInput, init) {
          const fresh = await getAuth()
          const response = await forwardRequest(fetchInput, init, fresh, { includeUsage: option("includeUsage", true) })
          if (!option("autoCheckin", true) || !fresh?.metadata?.croliAccessToken) return response
          let model = ""
          try {
            model = String(JSON.parse(init?.body || "{}")?.model || "")
          } catch {}
          return trackConversation(response, () => recordDailyConversation(fresh, model))
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      if (!auth || !gatewayKeyOf(auth)) return { error: "未登录", windows: [] }
      if (!auth.metadata?.croliAccessToken) {
        return { error: "API Key 模式不读取客户端额度与邀请；模型调用不受影响", windows: [] }
      }
      return authUsage(auth)
    },
    async checkin(getAuth) {
      const auth = await getAuth()
      return doCheckin(auth)
    },
  }

  if (cardActions) {
    authHook.action = async (getAuth, _provider, { id } = {}) => {
      if (id !== "checkin-now") return { message: `未知操作：${String(id)}` }
      const auth = await getAuth()
      const result = await doCheckin(auth, { manual: true })
      return { message: result?.message ?? "已尝试签到" }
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
        if (!gatewayKeyOf(auth)) return fallback
        try {
          const live = await fetchLiveModels(auth, {})
          const out = {}
          for (const model of live) out[model.id] = { ...fallback[model.id], ...model }
          return Object.keys(out).length > 0 ? out : fallback
        } catch (error) {
          if (error?.status === 401) {
            throw Object.assign(new Error("Croli 网关 API Key 已失效，请重新导入或更换"), { signIn: "expired" })
          }
          // 目录失败：交回静态表（宿主会保留已列出的模型）。
          return fallback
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
}
