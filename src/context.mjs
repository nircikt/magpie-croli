// src/context.mjs —— 供应商常量、网关地址、静态模型表
//
// 网关地址与模型 id 均来自公开网关的实测（2026-11 至 2026-12）。
// 静态表只做「目录拉不到」时的兜底，live 目录永远优先。

export const PROVIDER = "croli"
export const PROVIDER_NAME = "Croli"
export const BASE = "https://ds.croli.net/v1"
export const CREDITS_BASE = "https://ds.croli.net/credits"
export const RELAY_SEARCH = "https://api.croli.net/relay/api/relay/search"
export const CLERK_ISSUER = "https://clerk.croli.net"
export const CLERK_CLIENT_ID = "znV4SkcUsY1AektQ"
export const INVITE_PAGE = "https://www.croli.net/invite/"
export const SDK = "@ai-sdk/openai-compatible"

// 已确认不可服务的模型：不在 live 列表、直连 503。仅用于过滤，不参与展示。
const UNUSABLE = new Set(["grok-4.6"])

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
      // 免费试用用完后按积分计费���不能标 free，否则路由会反复派发已扣积分的模型。
      free: false,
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
