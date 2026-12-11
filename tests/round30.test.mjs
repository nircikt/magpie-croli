// tests/round30.test.mjs — 第三十轮自检回归（0.1.30）
// 覆盖：邀请链接主机白名单单一来源——invite.mjs 不再内联裸主机名 ["www.croli.net","croli.net"]，
// 改由 context.WEBSITE 派生 INVITE_HOSTS；round27 防漂移扫描补裸主机名字面量（要 https:// 前缀曾漏 invite.mjs）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { WEBSITE, INVITE_PAGE, INVITE_HOSTS } from "../src/context.mjs"
import { buildInviteUrl, parseCroliInviteInput } from "../src/invite.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const srcDir = fileURLToPath(new URL("../src/", import.meta.url))
const bareHostLiteral = /["'][a-z0-9.-]*croli\.net["']/

test("0.1.30：INVITE_HOSTS 由 WEBSITE 派生（含 www 主机与裸域名，两者都含当前 INVITE_PAGE 主机）", () => {
  const host = new URL(WEBSITE).hostname
  assert.ok(INVITE_HOSTS.includes(host))
  assert.ok(INVITE_HOSTS.includes(host.replace(/^www\./, "")))
  assert.ok(INVITE_HOSTS.includes(new URL(INVITE_PAGE).hostname))
})

test("0.1.30：parse/build 往返一致；官方主机+裸域名可解析，恶意子域与错误路径拒绝", () => {
  const built = buildInviteUrl("ABCD1234")
  const back = parseCroliInviteInput(built)
  assert.equal(back.ok, true)
  assert.equal(back.code, "ABCD1234")
  assert.equal(parseCroliInviteInput("https://www.croli.net/invite/?code=ABCD1234").ok, true)
  assert.equal(parseCroliInviteInput("https://croli.net/invite/?code=ABCD1234").ok, true)
  assert.equal(parseCroliInviteInput("https://evil.croli.net/invite/?code=ABCD1234").ok, false)
  assert.equal(parseCroliInviteInput("https://www.croli.net/other/?code=ABCD1234").ok, false)
  assert.equal(parseCroliInviteInput("http://www.croli.net/invite/?code=ABCD1234").ok, false)
})

test("0.1.30：src（除 context.mjs）无裸 croli.net 字面量，invite.mjs 引用 INVITE_HOSTS", () => {
  const offenders = []
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith(".mjs") || f === "context.mjs") continue
    if (bareHostLiteral.test(readFileSync(srcDir + f, "utf8"))) offenders.push(f)
  }
  assert.deepEqual(offenders, [])
  const inviteSrc = readFileSync(root + "src/invite.mjs", "utf8")
  assert.ok(inviteSrc.includes("INVITE_HOSTS"))
  assert.ok(!/\[["']www\.croli\.net["'],\s*["']croli\.net["']\]/.test(inviteSrc))
})
