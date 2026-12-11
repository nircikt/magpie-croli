// tests/round7.test.mjs —— 第七轮（0.1.8）回归：expires_in/expires_at 上限、畸形登录态、tmp 残骸
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { exchangeOAuthCode, refreshOAuthToken } from "../src/oauth.mjs"
import { importDesktopKey } from "../src/croli.mjs"
import { readDesktopAuth } from "../src/desktop-import.mjs"
import { writeJson } from "../src/store.mjs"

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1X3I3In0.sig"
const relayFetch = async () => new Response(JSON.stringify({
  resources: [{ sk: "csk_test_key_r7", url: "https://ds.croli.net/v1", models: ["gpt-5.6-sol"] }],
}), { status: 200, headers: { "content-type": "application/json" } })

test("0.1.8：expires_in 巨数（>10年）被拒，不再流到 toISOString 抛 RangeError", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 1e30 }), { status: 200 })
  await assert.rejects(exchangeOAuthCode({ code: "c", redirectUri: "http://127.0.0.1:1/cb", verifier: "v", fetchImpl }), /expires_in/)
  await assert.rejects(refreshOAuthToken("r", { fetchImpl }), /expires_in/)
})

test("0.1.8：auth.json expires_at 巨数归 0 兜底，导入不抛 RangeError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r7-"))
  const file = join(dir, "auth.json")
  try {
    writeFileSync(file, JSON.stringify({ access_token: JWT, refresh_token: "r", expires_at: 1e13 }))
    const r = await importDesktopKey({ authFile: file, fetchImpl: relayFetch })
    assert.equal(r.expiresAt, 0)
    assert.equal(r.metadata.croliExpiresAt, undefined)
    assert.equal(r.uid, "u_r7")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.8：数组登录态视同不存在，不当会话用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r7-"))
  const file = join(dir, "auth.json")
  try {
    writeFileSync(file, "[1,2,3]")
    assert.equal(await readDesktopAuth({ authFile: file }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.8：writeJson rename 失败返回 false 且不留 tmp 残骸", () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r7-"))
  const target = join(dir, "blocker.json")
  mkdirSync(target) // 目标是目录 → rename 必失败
  try {
    assert.equal(writeJson(target, { a: 1 }), false)
    assert.deepEqual(readdirSync(dir), ["blocker.json"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.8：正常 expires_in 仍通过（回归护栏不误伤）", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 }), { status: 200 })
  const r = await exchangeOAuthCode({ code: "c", redirectUri: "http://127.0.0.1:1/cb", verifier: "v", fetchImpl })
  assert.equal(r.expiresIn, 3600)
})