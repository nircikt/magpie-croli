// tests/round19.test.mjs — 第十九轮自检回归（0.1.19）
// 覆盖：邀请统计 finite≥0 闸门（写/读两侧）、邀请输入解析、请求改写保留 include_usage=false。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { writeInviteCache, readInviteCache, inviteCacheFile, parseCroliInviteInput } from "../src/invite.mjs"
import { rewriteJsonBody, ensureStreamUsage, stripModelPrefix } from "../src/request-rewrite.mjs"
import { writeJson, removeFile } from "../src/store.mjs"

const uniq = () => `r19_${Math.random().toString(36).slice(2, 10)}`

test("0.1.19：writeInviteCache 负数/Infinity/NaN 归 0，合法值保留", () => {
  const rec = writeInviteCache(uniq(), { code: "ABCD1234", inviterRewardCredits: -5, inviteeRewardCredits: Infinity, completedCount: -3, totalRewardCredits: "abc" })
  assert.equal(rec.inviterRewardCredits, 0)
  assert.equal(rec.inviteeRewardCredits, 0)
  assert.equal(rec.completedCount, 0)
  assert.equal(rec.totalRewardCredits, 0)
  const ok = writeInviteCache(uniq(), { code: "ABCD1234", inviterRewardCredits: 10, completedCount: 2 })
  assert.equal(ok.inviterRewardCredits, 10)
  assert.equal(ok.completedCount, 2)
})

test("0.1.19：readInviteCache 对损坏缓存的负数统计归 0", () => {
  const uid = uniq()
  const file = inviteCacheFile(uid)
  writeJson(file, { code: "ABCD1234", inviterRewardCredits: -9, completedCount: -1, totalRewardCredits: 1e999 })
  try {
    const rec = readInviteCache(uid)
    assert.equal(rec.inviterRewardCredits, 0)
    assert.equal(rec.completedCount, 0)
    assert.equal(rec.totalRewardCredits, 0)
  } finally {
    removeFile(file)
  }
})

test("0.1.19：邀请输入解析（官方链接/非官方拒绝/token 拒绝/裸码/自动）", () => {
  assert.equal(parseCroliInviteInput("https://www.croli.net/invite/?code=ABCD1234").code, "ABCD1234")
  assert.equal(parseCroliInviteInput("https://evil.com/invite/?code=ABCD1234").ok, false)
  assert.equal(parseCroliInviteInput("csk_secretkey").ok, false)
  assert.equal(parseCroliInviteInput("ABCD1234").code, "ABCD1234")
  assert.equal(parseCroliInviteInput("0").automatic, true)
  assert.equal(parseCroliInviteInput("").automatic, true)
})

test("0.1.19：请求改写保留显式 include_usage=false，剥前缀空串不写回", () => {
  assert.equal(rewriteJsonBody(JSON.stringify({ stream: true, stream_options: { include_usage: false } }), [ensureStreamUsage()]), JSON.stringify({ stream: true, stream_options: { include_usage: false } }))
  assert.equal(rewriteJsonBody(JSON.stringify({ model: "croli/" }), [stripModelPrefix("croli")]), JSON.stringify({ model: "croli/" }))
  assert.equal(JSON.parse(rewriteJsonBody(JSON.stringify({ model: "croli/gpt-6-luna" }), [stripModelPrefix("croli")])).model, "gpt-6-luna")
})