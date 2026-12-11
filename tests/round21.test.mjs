// tests/round21.test.mjs — 第二十一轮自检回归（0.1.21）
// 覆盖：额度卡封禁判定统一走 isBanned（须 403 + 封禁文案，读 data 信封），
// 非 403 瞬态错误文案偶含「banned/封禁」不得误显示永久封禁申诉文案。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { isBanned } from "../src/http.mjs"
import { CroliPlusPlugin } from "../index.mjs"

const uniq = () => `r21_${Math.random().toString(36).slice(2, 10)}`
const errResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("0.1.21：isBanned 须 403——502/503/429 含封禁字样不算封禁，403 封禁才算", () => {
  assert.equal(isBanned(502, { message: "upstream busy: account banned word" }), false)
  assert.equal(isBanned(503, { message: "服务暂不可用（封禁字样误入）" }), false)
  assert.equal(isBanned(429, { message: "rate limited banned" }), false)
  assert.equal(isBanned(403, { message: "User has been banned" }), true)
  assert.equal(isBanned(403, { message: "403 Forbidden" }), false)
})

async function usageWith(status, body) {
  const uid = uniq()
  const plugin = await CroliPlusPlugin(
    { magpie: { option: () => false, cardActions: false } },
    { fetch: async () => errResponse(status, body) },
  )
  const auth = { key: "csk_test", uid, expires: Date.now() + 3_600_000, metadata: { userId: uid, croliAccessToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1In0.sig" } }
  return await plugin.auth.usage(async () => auth)
}

test("0.1.21：502 瞬态错误文案含 banned 不误显示永久封禁申诉文案", async () => {
  const result = await usageWith(502, { message: "upstream busy: account banned word in text" })
  const text = String(result.error ?? "")
  assert.ok(!text.includes("账号已被上游封禁"), `不应误判封禁：${text}`)
  assert.ok(text.includes("模型调用不受影响"), `应保留瞬态提示：${text}`)
})

test("0.1.21：真实 403 封禁仍显示封禁申诉文案", async () => {
  const result = await usageWith(403, { message: "User has been banned" })
  const text = String(result.error ?? "")
  assert.ok(text.includes("账号已被上游封禁"), `应判封禁：${text}`)
})