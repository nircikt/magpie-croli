// tests/round20.test.mjs — 第二十轮自检回归（0.1.20）
// 覆盖：oauth 坏形状 200 错误定型（status/code）、轮换 refresh_token 携带、
// invalid_grant 终局码不回退、refreshAccount 坏形状自愈写回磁盘血缘。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { refreshOAuthToken, exchangeOAuthCode } from "../src/oauth.mjs"
import { refreshAccount } from "../src/croli-account.mjs"

const uniq = () => `r20_${Math.random().toString(36).slice(2, 10)}`
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const jwtFor = (sub) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`

test("0.1.20：refreshOAuthToken 坏形状 200 带 status/code 并携带轮换 refresh_token", async () => {
  await assert.rejects(
    () => refreshOAuthToken("old_rt", { fetchImpl: async () => json({ refresh_token: "new_rotated_rt", expires_in: 3600 }) }),
    (e) => e.status === 502 && e.code === "upstream_error" && e.rotatedRefresh === "new_rotated_rt",
  )
})

test("0.1.20：exchangeOAuthCode 坏形状 200 带 status/code", async () => {
  await assert.rejects(
    () => exchangeOAuthCode({ code: "c", redirectUri: "http://127.0.0.1:1/callback", verifier: "v", fetchImpl: async () => json({ refresh_token: "rt", expires_in: 3600 }) }),
    (e) => e.status === 502 && e.code === "upstream_error",
  )
})

test("0.1.20：invalid_grant 仍归 401 sign_in_required（终局码不回退）", async () => {
  await assert.rejects(
    () => refreshOAuthToken("old_rt", { fetchImpl: async () => json({ error: "invalid_grant" }, 400) }),
    (e) => e.status === 401 && e.code === "sign_in_required",
  )
})

test("0.1.20：refreshAccount 坏形状把轮换 refresh_token 写回磁盘血缘，保留 access_token", async () => {
  const uid = uniq()
  const file = join(tmpdir(), `croli-r20-${uniq()}.json`)
  const accessToken = jwtFor(uid)
  await writeFile(file, JSON.stringify({ access_token: accessToken, refresh_token: "consumed_rt", expires_at: 1_900_000_000 }), "utf8")
  const auth = { key: "csk_x", refresh: "consumed_rt", uid, expires: Date.now() + 3_600_000, metadata: { userId: uid, croliAccessToken: accessToken } }
  try {
    await assert.rejects(
      () => refreshAccount(auth, { fetchImpl: async () => json({ refresh_token: "rotated_rt", expires_in: 3600 }), env: { CROLI_AUTH_FILE: file }, platform: "win32" }),
      (e) => e.status === 502,
    )
    const doc = JSON.parse(await readFile(file, "utf8"))
    assert.equal(doc.refresh_token, "rotated_rt", "轮换 refresh_token 应写回")
    assert.equal(doc.access_token, accessToken, "原 access_token 保留")
  } finally {
    await rm(file, { force: true })
  }
})

test("0.1.20：坏形状无新轮换（refresh_token 缺省回退已消耗值）不写回磁盘", async () => {
  const uid = uniq()
  const file = join(tmpdir(), `croli-r20-${uniq()}.json`)
  const accessToken = jwtFor(uid)
  await writeFile(file, JSON.stringify({ access_token: accessToken, refresh_token: "consumed_rt", expires_at: 1_900_000_000 }), "utf8")
  const auth = { key: "csk_x", refresh: "consumed_rt", uid, expires: Date.now() + 3_600_000, metadata: { userId: uid, croliAccessToken: accessToken } }
  try {
    await assert.rejects(
      () => refreshAccount(auth, { fetchImpl: async () => json({ expires_in: 3600 }), env: { CROLI_AUTH_FILE: file }, platform: "win32" }),
      (e) => e.status === 502,
    )
    const doc = JSON.parse(await readFile(file, "utf8"))
    assert.equal(doc.refresh_token, "consumed_rt", "无新轮换不写回")
  } finally {
    await rm(file, { force: true })
  }
})