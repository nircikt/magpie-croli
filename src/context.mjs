// src/context.mjs —— 供应商常量、网关地址、静态模型表
//
// 网关地址与模型 id 均来自公开网关的实测（2026-11 至 2026-12）。
// 静态表只做「目录拉不到」时的兜底，live 目录永远优先。

export const PROVIDER = "croli"

export const BASE = "https://ds.croli.net/v1"
export const CREDITS_BASE = "https://ds.croli.net/credits"
export const RELAY_SEARCH = "https://api.croli.net/relay/api/relay/search"
export const CLERK_ISSUER = "https://clerk.croli.net"
export const CLERK_CLIENT_ID = "znV4SkcUsY1AektQ"
// 0.1.27：官网主页单一来源——index.mjs 登录入口 URL 不再内联（round25 防漂移扫描曾漏 index.mjs）。
export const WEBSITE = "https://www.croli.net/"
export const INVITE_PAGE = `${WEBSITE}invite/`
// 邀请链接主机白名单由 WEBSITE 单一派生（www 主机 + 去 www 后的裸域名）——
// 旧版 invite.mjs 内联 ["www.croli.net","croli.net"] 与 INVITE_PAGE 脱钩，域名迁移后
// buildInviteUrl 生成的链接会被 parseCroliInviteInput 自拒（round30 修复）。
export const INVITE_HOSTS = Object.freeze(
  [new URL(WEBSITE).hostname, new URL(WEBSITE).hostname.replace(/^www\./, "")].filter((h, i, a) => a.indexOf(h) === i),
)
export const SDK = "@ai-sdk/openai-compatible"

// 已确认不可服务的模型：不在 live 列表、直连 503。仅用于过滤，不参与展示。
export const UNUSABLE = new Set(["grok-4.6"])

// 各模型的窗口 / 输出上限。live 目录只给 id，不给我窗口，这些是实测/同族口径。
export const MODEL_SPECS = Object.freeze([
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", context: 1_048_576, output: 384_000, vision: true },
  { id: "gpt-6-luna", name: "GPT-6 Luna", context: 1_050_000, output: 128_000, vision: true },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", context: 1_050_000, output: 128_000, vision: true },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", context: 1_000_000, output: 128_000, vision: true },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", context: 1_000_000, output: 128_000, vision: true },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", context: 1_000_000, output: 128_000, vision: true },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", context: 1_000_000, output: 128_000, vision: true },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", context: 1_048_576, output: 65_536, vision: false },
])

export function isUsableModel(id) {
  return MODEL_SPECS.some((spec) => spec.id === id) && !UNUSABLE.has(id)
}

// 0.1.45：模型 id 是上游 /models 提供的外部输入，会被当成目录对象的键
//（index.mjs `out[model.id] = …`）。`__proto__` 作键会触发 Object.prototype 的
// accessor → 不建自有属性而是**改目录对象的原型**，该模型静默丢失；若它是唯一条目，
// Object.keys(out).length===0 → 整个上游目录被当空目录回落静态表。
// `toString`/`hasOwnProperty`/`constructor` 作键会覆盖对象方法 → 宿主字符串化或
// 判存在时 TypeError。这里把「Object.prototype 上的任何键名」一律判为不安全 id，
// 与 UNUSABLE 同款在入口丢弃（单一来源，静态表内置 id 天然安全）。
export function isSafeModelId(id) {
  return typeof id === "string" && id.trim() !== "" && !Object.prototype.hasOwnProperty.call(Object.prototype, id)
}

// 上游新增但静态表未收录的模型：保守透传，避免动态目录被内置表卡成白名单。
// 窗口取内置表下界，能力按 text-only + toolcall 放行；不宣称 image/reasoning。
export function liveModelEntry(row) {
  const id = String(row?.id ?? "").trim()
  const spec = MODEL_SPECS.find((item) => item.id === id)
  if (spec) return { id, name: spec.name }
  return {
    id,
    name: String(row?.name ?? row?.display_name ?? id).slice(0, 120),
    api: { id, url: BASE, npm: SDK },
    status: "active",
    free: false,
    tool_call: true,
    toolcall: true,
    limit: { context: 1_000_000, output: 128_000 },
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: false,
      toolcall: true,
      attachment: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    // 0.1.15：reasoning:false 不宣称思考档——variants 配 reasoning false 会诱导宿主发 reasoning_effort 被上游 400。
    variants: {},
  }
}

/** 静态模型表：config hook 与目录失败时的返回值。 */
export function staticModels() {
  const out = {}
  for (const spec of MODEL_SPECS) {
    if (UNUSABLE.has(spec.id)) continue
    out[spec.id] = {
      id: spec.id,
      name: spec.name,
      api: { id: spec.id, url: BASE, npm: SDK },
      status: "active",
      // 免费试用用完后按积分计费，不能标 free，否则路由会反复派发已扣积分的模型。
      free: false,
      // 0.1.14：顶层字段与 capabilities 同写——宿主换判定路径时不会静默关能力。
      reasoning: true,
      attachment: spec.vision,
      // 两处两种拼写都要给：config 静态用 tool_call，provider.models 用 toolcall。
      // 少任何一个都会让工具调用被静默关闭。
      tool_call: true,
      toolcall: true,
      limit: { context: spec.context, output: spec.output },
      modalities: { input: spec.vision ? ["text", "image"] : ["text"], output: ["text"] },
      capabilities: {
        temperature: true,
        reasoning: true,
        toolcall: true,
        attachment: spec.vision,
        input: { text: true, image: spec.vision, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
      variants: { low: {}, medium: {}, high: {} },
    }
  }
  return out
}
