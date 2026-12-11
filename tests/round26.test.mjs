// tests/round26.test.mjs — 第二十六轮自检回归（0.1.26）
// 覆盖：guard inFlight 仅诊断（take +1 / release -1 / 超额归 0），并发由宿主 maxConcurrency 治理、
// 不做 guard 级并发闸；guardState 快照一致。修正 takeChatSlot 注释「并发上限」文档漂移。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { guardOf, guardState, takeChatSlot, releaseChatSlot } from "../src/guard.mjs"

const uniq = () => `r26_${Math.random().toString(36).slice(2, 10)}`
const authOf = (uid) => ({ uid, metadata: { userId: uid } })

test("0.1.26：inFlight 诊断计数 take +1 / release -1 / 超额 release 归 0", async () => {
  const auth = authOf(uniq())
  await takeChatSlot(auth, { minIntervalMs: 0 })
  await takeChatSlot(auth, { minIntervalMs: 0 })
  assert.equal(guardState(auth).inFlight, 2)
  releaseChatSlot(auth)
  assert.equal(guardState(auth).inFlight, 1)
  releaseChatSlot(auth)
  releaseChatSlot(auth) // 超额
  assert.equal(guardState(auth).inFlight, 0)
})

test("0.1.26：并发 take 不受 guard 级并发闸（minIntervalMs=0 六道全成功，并发归宿主治理）", async () => {
  const auth = authOf(uniq())
  await Promise.all(Array.from({ length: 6 }, () => takeChatSlot(auth, { minIntervalMs: 0 })))
  assert.equal(guardState(auth).inFlight, 6)
  for (let i = 0; i < 6; i++) releaseChatSlot(auth)
  assert.equal(guardState(auth).inFlight, 0)
})

test("0.1.26：guardState 快照与 take 同步（windowCount/dayCount/inFlight 一致）", async () => {
  const auth = authOf(uniq())
  await takeChatSlot(auth, { minIntervalMs: 0 })
  await takeChatSlot(auth, { minIntervalMs: 0 })
  const st = guardState(auth)
  assert.equal(st.inFlight, 2)
  assert.equal(st.windowCount, 2)
  assert.equal(st.dayCount, 2)
  assert.equal(st.banned, false)
  releaseChatSlot(auth)
  releaseChatSlot(auth)
})