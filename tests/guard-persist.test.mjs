// tests/guard-persist.test.mjs —— 护栏状态持久化：封禁跨重启保留，预算跨日重置
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileOf, removeFile, writeJson } from "../src/store.mjs"
import { fingerprint } from "../src/credential.mjs"
import { accountKeyOf, guardOf, guardState, markGuardBanned, localDayKey } from "../src/guard.mjs"

// 用真实文件读路径验证：guardOf 会从该文件恢复状态。
// 注意：生产持久化的写入被 NODE_TEST_CONTEXT 禁用，所以这里预置文件后只读验证。
const authOf = (id) => ({ uid: id, metadata: { userId: id } })

test("预置封禁态文件 → guardOf 恢复为 banned", () => {
  const auth = authOf("persist-banned")
  const file = fileOf("croli-plus-guard", fingerprint(accountKeyOf(auth)))
  writeJson(file, { banned: true, cooldownUntil: 0, backoffMs: 0, dayKey: localDayKey(), dayCount: 7 })
  try {
    const g = guardOf(auth)
    assert.equal(g.banned, true)
    assert.equal(g.dayCount, 7)
    assert.equal(guardState(auth).banned, true)
  } finally {
    removeFile(file)
  }
})

test("F1: 同时有旧 access 与新 key 时 accountKeyOf 与凭据优先级一致，不分裂", () => {
  // 0.1.1 改顶层 key 的残留：旧版 accountKeyOf 把 access 排在 key 前，
  // 而 credential.rawCredentialOf 是 key 优先，导致同一账号算出两个 guard 文件。
  const withBoth = { access: "csk_OLD", key: "csk_NEW", metadata: { kind: "croli-gateway-key" } }
  const onlyKey = { key: "csk_NEW", metadata: { kind: "croli-gateway-key" } }
  assert.equal(accountKeyOf(withBoth), accountKeyOf(onlyKey), "有无旧 access 都应落到新 key 的同一状态文件")
  const withUid = { uid: "user_X", access: "csk_OLD", key: "csk_NEW" }
  assert.equal(accountKeyOf(withUid), "user_X", "稳定 uid 优先于任何凭据")
})

test("跨日预置的 dayCount 自动归零，封禁态保留", () => {
  const auth = authOf("persist-newday")
  const file = fileOf("croli-plus-guard", fingerprint(accountKeyOf(auth)))
  writeJson(file, { banned: true, dayKey: "2000-01-01", dayCount: 499, chatDay: "2000-01-01", chatDone: true })
  try {
    const g = guardOf(auth)
    assert.equal(g.banned, true, "封禁是永久态，跨日不清")
    assert.equal(g.dayCount, 0, "跨日预算归零")
    assert.equal(g.chatDone, false, "跨日首聊状态归零")
  } finally {
    removeFile(file)
  }
})
