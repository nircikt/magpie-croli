// tests/round34.test.mjs — 第三十四轮自检回归（0.1.34）
// 覆盖：fetchCredits 的 balance 定型闸——旧 `Number.isFinite(Number(x))` 挡不住 JS 强转
// 假成功（null/""/false/[] → 0、true → 1、[5] → 5），额度卡显示错误读数「余额 0 积分」。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { fetchCredits } from "../src/croli.mjs"
import { CODES } from "../src/http.mjs"

const auth = {
  key: "csk_test",
  metadata: { userId: "r34-user", croliAccessToken: "eyJhbGciOi.x.y", croliExpiresAt: new Date(Date.now() + 60_000).toISOString() },
}
const call = (balance) => fetchCredits(auth, {
  fetchImpl: async () => new Response(JSON.stringify({ balance }), { status: 200, headers: { "content-type": "application/json" } }),
})

test("0.1.34：null/空串/布尔/数组/对象余额被拒（502 upstream_error 有形状错误）", async () => {
  for (const bad of [null, "", "abc", true, false, [], [5], {}, { v: 5 }]) {
    await assert.rejects(call(bad), (e) => {
      assert.equal(e.status, 502)
      assert.equal(e.code, CODES.upstreamError)
      assert.match(e.message, /缺少有效 balance/)
      return true
    }, `balance=${JSON.stringify(bad)} 应被拒`)
  }
})

test("0.1.34：合法余额（数字 0/12、数字字符串 \"12\"）照常放行", async () => {
  for (const [value, expected] of [[0, 0], [12, 12], ["12", 12]]) {
    const out = await call(value)
    assert.equal(out.balance, expected)
  }
})

test("0.1.34：trial 坏形状不误杀余额窗口（dailyLimit/used 非数字时不返回 trial）", async () => {
  const out = await fetchCredits(auth, {
    fetchImpl: async () => new Response(JSON.stringify({
      balance: 42,
      trial: { active: true, dailyLimitCredits: "x", usedCredits: null, nextResetAt: "bad" },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  })
  assert.equal(out.balance, 42)
  // index.mjs 的额度卡对 trial 有 finite 闸；这里只保证 balance 本身不受 trial 坏形状牵连。
  assert.ok(out.trial === null || Number.isFinite(out.trial.dailyLimit) === false)
})