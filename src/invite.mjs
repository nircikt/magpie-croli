// src/invite.mjs —— 邀请码的界面输入与缓存
//
// 邀请关系只在注册那一刻绑定：链接必须来自官方邀请页，事后补不上。
// 缓存只存可公开的 code / URL / 奖励统计，不存 token。

import { fingerprint } from "./credential.mjs"
import { creditAmount } from "./numeric.mjs"
import { INVITE_PAGE, INVITE_HOSTS } from "./context.mjs"
import { readJson, writeJson } from "./store.mjs"
import { join } from "node:path"
import { cacheDir } from "./store.mjs"

const INVITE_BASE_PATH = new URL(INVITE_PAGE).pathname.replace(/\/+$/, "")
const INVITE_PATHS = Object.freeze([INVITE_BASE_PATH, INVITE_BASE_PATH + "/"])

// 0.1.19：邀请统计与 rewardOf/签到 creditsAwarded 同口径——finite 且 ≥0，否则归 0。
// 旧 Number(x)||0 放行负数（显示「已完成 -3 人」/负奖励），Infinity 经 JSON.stringify 变 null。
// 0.1.35：改用 numeric.creditAmount——旧 `Number(value)` 会把 true→1、[3]→3 强转成合法人数/奖励，
// 「已完成 1 人」等虚假统计。只放行数字与十进制数字字符串。
const nonNeg = (value) => creditAmount(value)

export function buildInviteUrl(code) {
  const value = String(code ?? "").trim()
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(value)) throw new Error("Croli 邀请码形状无效")
  const url = new URL(INVITE_PAGE)
  url.searchParams.set("code", value)
  return url.toString()
}

/**
 * 解析用户在登录方式里填的邀请输入：
 * 空 / "0" / "1" → 自动使用当前账号的邀请码；
 * 官方邀请链接 → 提取 code；
 * 裸码 → 直接用。
 */
export function parseCroliInviteInput(value) {
  const raw = String(value ?? "").trim()
  if (!raw || raw === "0" || raw === "1") return { ok: true, code: "", url: "", automatic: true }
  let code = raw
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== "https:" || !INVITE_HOSTS.includes(parsed.hostname) || !INVITE_PATHS.includes(parsed.pathname)) {
        return { ok: false, reason: "邀请链接必须是 Croli 官方 https 邀请地址" }
      }
      code = String(parsed.searchParams.get("code") ?? "").trim()
    } catch {
      return { ok: false, reason: "邀请链接格式无效" }
    }
  }
  if (/^(?:csk_|eyJ|bearer\s|refresh[_-]|access[_-])/i.test(code)) {
    return { ok: false, reason: "这里只能填写邀请码，不能填写 token 或网关 Key" }
  }
  try {
    return { ok: true, code, url: buildInviteUrl(code), automatic: false }
  } catch {
    return { ok: false, reason: "邀请码格式无效" }
  }
}

export function inviteCacheFile(uid) {
  return join(cacheDir(), `croli-plus-invite-${fingerprint(uid)}.json`)
}

export function readInviteCache(uid) {
  const cached = readJson(inviteCacheFile(uid), null)
  if (!cached || typeof cached !== "object" || !/^[A-Za-z0-9_-]{4,128}$/.test(String(cached.code ?? ""))) return null
  const number = nonNeg
  return {
    code: String(cached.code),
    url: buildInviteUrl(cached.code),
    inviterRewardCredits: number(cached.inviterRewardCredits),
    inviteeRewardCredits: number(cached.inviteeRewardCredits),
    completedCount: number(cached.completedCount),
    totalRewardCredits: number(cached.totalRewardCredits),
    updatedAt: number(cached.updatedAt),
  }
}

/** 缓存写失败时的回退记录：与 writeInviteCache 同形状（buildInviteUrl 单一来源 + nonNeg 闸门），
 * 不让 g.inviteRecord 出现缺数值字段/内联拼 URL 的异形（0.1.24 形状一致性加固）。 */
export function inviteFallbackOf(code, data, stats) {
  const value = String(code ?? "").trim()
  let url = ""
  try { url = buildInviteUrl(value) } catch {}
  return {
    code: value,
    url,
    inviterRewardCredits: nonNeg(data?.inviterRewardCredits),
    inviteeRewardCredits: nonNeg(data?.inviteeRewardCredits),
    completedCount: nonNeg(stats?.completedCount ?? stats?.totalCount),
    totalRewardCredits: nonNeg(stats?.totalRewardCredits),
    updatedAt: Date.now(),
  }
}

export function writeInviteCache(uid, value) {
  if (!value?.code) return null
  const record = {
    code: String(value.code),
    inviterRewardCredits: nonNeg(value.inviterRewardCredits),
    inviteeRewardCredits: nonNeg(value.inviteeRewardCredits),
    completedCount: nonNeg(value.completedCount),
    totalRewardCredits: nonNeg(value.totalRewardCredits),
    updatedAt: Date.now(),
  }
  // 0.1.8：测试/探针进程不写真实缓存（与 guard 同款门控）。
  // 0.1.11：test-mode 也返回含 url 的同形状记录——否则额度卡邀请窗口无 display、签到文案「邀请链接：undefined」。
  if (process.env.NODE_TEST_CONTEXT) {
    let url = ""
    try { url = buildInviteUrl(record.code) } catch {}
    return { ...record, url }
  }
  writeJson(inviteCacheFile(uid), record)
  return readInviteCache(uid)
}
