// tests/round18.test.mjs — 第十八轮自检回归（0.1.18）
// 覆盖：403 封禁判定与 isBanned 同口径（英文变体/中文/裸 banned）、设备 403 不误封、
// 404 不置封禁、封禁后本地停打不再触上游。
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { forwardRequest, BASE } from "../src/croli.mjs"
import { guardState } from "../src/guard.mjs"

const uniq = () => `r18_${Math.random().toString(36).slice(2, 10)}`
const keyAuth = (uid) => ({ type: "api", key: `csk_${uid}`, uid, metadata: { userId: uid } })
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const chatBody = JSON.stringify({ model: "m", messages: [] })
const chatUrl = `${BASE}/chat/completions`

test("0.1.18：403 封禁全词形置 banned（英文变体/中文/裸 banned）", async () => {
  for (const msg of ["User has been banned", "Your account is banned", "账号已被封禁", "该账号被封", "banned"]) {
    const auth = keyAuth(uniq())
    const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
      fetchImpl: async () => json({ error: { message: msg } }, 403),
    })
    assert.equal(res.status, 403, msg)
    assert.equal(guardState(auth).banned, true, msg)
  }
})

test("0.1.18：设备签名 403 不误封账号", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "bad_signature device auth failed" } }, 403),
  })
  assert.equal(res.status, 403)
  assert.equal(guardState(auth).banned, false)
})

test("0.1.18：404 不置封禁", async () => {
  const auth = keyAuth(uniq())
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, {
    fetchImpl: async () => json({ error: { message: "model not found" } }, 404),
  })
  assert.equal(guardState(auth).banned, false)
})

test("0.1.18：封禁后本地停打，第二次请求不再触上游", async () => {
  const auth = keyAuth(uniq())
  let hits = 0
  const fetchImpl = async () => { hits++; return json({ error: { message: "Your account is banned" } }, 403) }
  await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl })
  assert.equal(guardState(auth).banned, true)
  assert.equal(hits, 1)
  const res2 = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, auth, { fetchImpl })
  assert.equal(res2.status, 403)
  assert.equal(hits, 1, "封禁后不得再打上游")
})