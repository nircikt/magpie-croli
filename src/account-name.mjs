// src/account-name.mjs —— 账号显示名
//
// accountId 是「名字」不是「身份」：手机号（去掉国家码后 ≥11 位）打码，
// 邮箱 / 昵称照常，内部 ID 一律不当名字（那进 uid），取不到就给空串让宿主回退。

const IDENTIFIER = /^(?:iam::|urn:|[0-9a-f]{8}-[0-9a-f]{4}-)/i

export function maskPhone(value) {
  let digits = String(value ?? "").replace(/[^\d]/g, "")
  // G3：13 位且 86 开头剥国家码，避免打码前三位混入 86。
  if (digits.length === 13 && digits.startsWith("86")) digits = digits.slice(2)
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

export function looksLikeIdentifier(value) {
  const text = String(value ?? "").trim()
  return !text || IDENTIFIER.test(text) || /^[0-9a-f]{32,}$/i.test(text)
}

export function accountLabelOf(metadata) {
  const md = metadata ?? {}
  const phone = maskPhone(md.phone || md.phoneNumber || "")
  if (phone) return phone
  const email = String(md.email || "").trim()
  if (email && email.includes("@")) return email
  // 0.1.11：类型守卫须在回退链内——truthy 非字符串 name（42/true/{}）会短路 || 链，
  // 使 nickname/username 永不生效。取第一个「非空字符串」候选。
  const raw = [md.name, md.nickname, md.username].find((v) => typeof v === "string" && v.trim()) ?? ""
  const name = raw.trim()
  if (name && !looksLikeIdentifier(name)) return name.slice(0, 40)
  return ""
}

export function resolveAccountLabel(metadata) {
  return accountLabelOf(metadata)
}
