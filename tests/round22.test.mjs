// tests/round22.test.mjs — 第二十二轮自检回归（0.1.22）
// 覆盖：classifyVendorError 封禁文案域与 isBanned 对齐（200 信封封禁全词形归 403），
// 非封禁分类不回退；账户路径 200 封禁信封经 guard 置 banned。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { vendorErrorOf } from "../src/croli.mjs"
import { checkinToday, accountGuardState } from "../src/croli-account.mjs"

const uniq = () => `r22_${Math.random().toString(36).slice(2, 10)}`
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("0.1.22：200 信封封禁全词形归 403（与 isBanned 同文案域）", () => {
  for (const msg of ["User has been banned", "Your account is banned", "该账号被封", "banned", "账号已被封禁", "account_deactivated"]) {
    assert.equal(vendorErrorOf({ error: { message: msg } })?.status, 403, msg)
  }
})

test("0.1.22：非封禁分类不回退（insufficient permissions→502 / quota→429 / unauthenticated→401）", () => {
  assert.equal(vendorErrorOf({ error: { message: "insufficient permissions" } })?.status, 502)
  assert.equal(vendorErrorOf({ error: { message: "quota exceeded" } })?.status, 429)
  assert.equal(vendorErrorOf({ error: { message: "unauthenticated" } })?.status, 401)
})

test("0.1.22：账户路径 200 封禁信封经 guard 置 banned，后续本地停打", async () => {
  const uid = uniq()
  const auth = { uid, metadata: { userId: uid, croliAccessToken: "x.y.z" } }
  let hits = 0
  const fetchImpl = async () => { hits++; return json({ error: { message: "Your account is banned" } }) }
  await assert.rejects(() => checkinToday(auth, { fetchImpl }), (e) => e.status === 403)
  assert.equal(accountGuardState(auth).banned, true, "200 封禁信封应置 banned")
  await assert.rejects(() => checkinToday(auth, { fetchImpl }), /封禁/)
  assert.equal(hits, 1, "封禁后不得再打上游")
})