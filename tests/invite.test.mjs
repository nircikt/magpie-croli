// tests/invite.test.mjs —— 邀请输入解析：官方链接 / 裸码 / 自动 / 拒绝 token
import { test } from "node:test"
import assert from "node:assert/strict"

import { buildInviteUrl, parseCroliInviteInput } from "../src/invite.mjs"

test("空值 / 0 / 1 表示自动使用当前账号邀请码", () => {
  for (const value of ["", "0", "1", undefined]) {
    const parsed = parseCroliInviteInput(value)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.automatic, true)
  }
})

test("官方邀请链接提取 code", () => {
  const parsed = parseCroliInviteInput("https://www.croli.net/invite/?code=ABCD1234")
  assert.equal(parsed.ok, true)
  assert.equal(parsed.code, "ABCD1234")
  assert.equal(parsed.url, buildInviteUrl("ABCD1234"))
})

test("裸码直接使用", () => {
  const parsed = parseCroliInviteInput("ABCD1234")
  assert.equal(parsed.ok, true)
  assert.equal(parsed.code, "ABCD1234")
})

test("拒绝 token / 网关 Key", () => {
  assert.equal(parseCroliInviteInput("csk_abc").ok, false)
  assert.equal(parseCroliInviteInput("eyJhbGciOi").ok, false)
})

test("拒绝非官方域名的邀请链接", () => {
  assert.equal(parseCroliInviteInput("https://evil.example/invite/?code=ABCD").ok, false)
})

test("buildInviteUrl 拒绝非法码", () => {
  assert.throws(() => buildInviteUrl("a"), /形状无效/)
})
