// tests/compliance.test.mjs —— 合规护栏：封禁熔断 / 429 退避，冷却与封禁态零上游请求
import { test } from "node:test"
import assert from "node:assert/strict"

import { recordDailyConversation, accountGuardState } from "../src/croli-account.mjs"

test("封禁熔断：403 banned 后账户侧不再发请求", async () => {
  const auth = { uid: "u-test-banned", metadata: { userId: "u-test-banned", croliAccessToken: "x.y.z" } }
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(JSON.stringify({ message: "User has been banned" }), { status: 403 })
  }
  await assert.rejects(() => recordDailyConversation(auth, "m", { fetchImpl }), /banned/i)
  assert.equal(accountGuardState(auth).banned, true)
  const before = calls
  const r = await recordDailyConversation(auth, "m", { fetchImpl })
  assert.equal(r.status, "guarded")
  assert.equal(calls, before)
})

test("429 退避：冷却期内不再发请求", async () => {
  const auth = { uid: "u-test-429", metadata: { userId: "u-test-429", croliAccessToken: "x.y.z" } }
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(JSON.stringify({ message: "rate limited" }), { status: 429 })
  }
  await assert.rejects(() => recordDailyConversation(auth, "m", { fetchImpl }))
  assert.ok(accountGuardState(auth).cooldownUntil > Date.now())
  const before = calls
  const r = await recordDailyConversation(auth, "m", { fetchImpl })
  assert.equal(r.status, "guarded")
  assert.equal(calls, before)
})