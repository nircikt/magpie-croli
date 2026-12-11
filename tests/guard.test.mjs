// tests/guard.test.mjs —— 全账号护栏：限速 / 封禁隔离 / 429 退避
import { test } from "node:test"
import assert from "node:assert/strict"

import { accountGuardState, recordDailyConversation } from "../src/croli-account.mjs"
import { forwardRequest } from "../src/croli.mjs"
import { assertGuardAllowed, guardOf, guardState, localDayKey, markGuardBanned, noteGuardFailure, releaseChatSlot, takeChatSlot } from "../src/guard.mjs"

const authOf = (id) => ({ access: `csk_${id}`, uid: id, metadata: { userId: id, croliAccessToken: "x.y.z" } })

test("60 秒滑窗上限：第 21 次请求被本地拒绝，不动上游", async () => {
  const auth = authOf("guard-window")
  for (let i = 0; i < 20; i++) {
    await takeChatSlot(auth, { minIntervalMs: 0 })
    releaseChatSlot(auth)
  }
  let sent = 0
  const fetchImpl = async () => { sent++; return new Response("{}", { status: 200 }) }
  await assert.rejects(takeChatSlot(auth, { minIntervalMs: 0 }), (e) => e.status === 429)
  const response = await forwardRequest("https://ds.croli.net/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "m", messages: [] }),
  }, auth, { fetchImpl })
  assert.equal(response.status, 429)
  assert.equal(accountGuardState(auth).banned, false)
  assert.equal(sent, 0)
  assert.equal(guardState(auth).windowCount, 20)
})

test("封禁按账号隔离：A 号封禁不影响 B 号请求", () => {
  const a = authOf("guard-ban-a")
  const b = authOf("guard-ban-b")
  markGuardBanned(a)
  assert.equal(guardState(a).banned, true)
  assert.equal(guardState(b).banned, false)
  assert.throws(() => assertGuardAllowed(a), /封禁/)
  assert.doesNotThrow(() => assertGuardAllowed(b))
})

test("429 退避：冷却期本地拒绝，不重试上游", async () => {
  const auth = authOf("guard-429")
  noteGuardFailure(auth, { status: 429 })
  assert.ok(guardState(auth).cooldownUntil > Date.now())
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response("{}", { status: 200 }) }
  const r = await recordDailyConversation(auth, "m", { fetchImpl })
  assert.equal(r.status, "guarded")
  assert.equal(calls, 0)
})

test("首聊日上限：当天结算后只本地返回，零上游请求", async () => {
  const auth = authOf("guard-daily")
  guardOf(auth).chatDone = true
  guardOf(auth).chatDay = localDayKey()
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response("{}", { status: 200 }) }
  const r = await recordDailyConversation(auth, "m", { fetchImpl })
  assert.equal(r.status, "done")
  assert.equal(calls, 0)
})