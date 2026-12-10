// src/credential.mjs —— 凭据种类、账号身份与指纹
//
// 凭据只按运行时缓存 → metadata.kind → 形状探测判断，不按 auth.type 猜。
// uid 优先取厂商 id（metadata.userId / JWT sub），取不到再用凭据指纹。

import { createHash } from "node:crypto"

export function rawCredentialOf(auth) {
  if (!auth) return ""
  // 顶层 key 优先（宿主可移除形状）；access 只作老记录兼容兜底。
  // 顺序不能反：续期把新 Key 写进 key 后，若仍优先读 access 会一直用旧 Key。
  if (typeof auth.key === "string" && auth.key.trim()) return auth.key.trim()
  if (typeof auth.access === "string" && auth.access.trim()) return auth.access.trim()
  return ""
}

export function fingerprint(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 16)
}

/**
 * 凭据种类：
 *   "gateway-key" —— csk_ 网关 Key（调用模型用，不能读账户接口）
 *   "session"     —— 带 croliAccessToken 的完整会话（模型 + 账户接口）
 *   "jwt"         —— 只有登录 JWT（未换网关 Key，无法调用模型）
 */
export function credentialKindOf(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  if (metadata.kind === "croli-gateway-key") return "session"
  const token = rawCredentialOf(auth)
  if (token.startsWith("csk_")) return "gateway-key"
  if (/^eyJ[A-Za-z0-9_-]+\./.test(token)) return "jwt"
  if (metadata.croliAccessToken) return "session"
  return "unknown"
}

function jwtSub(token) {
  try {
    const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    const payload = JSON.parse(Buffer.from(part, "base64").toString("utf8"))
    return String(payload.sub ?? "")
  } catch {
    return ""
  }
}

/** 账号身份：厂商 userId → JWT sub → 凭据指纹。 */
export function uidOf(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  if (metadata.userId) return String(metadata.userId)
  if (metadata.uid) return String(metadata.uid)
  if (auth?.uid) return String(auth.uid)
  const jwt = metadata.croliAccessToken
  const sub = jwt ? jwtSub(jwt) : ""
  if (sub) return sub
  const token = rawCredentialOf(auth)
  return token ? `fp:${fingerprint(token)}` : ""
}

export function accountJwtOf(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  return String(metadata.croliAccessToken ?? "").trim()
}
