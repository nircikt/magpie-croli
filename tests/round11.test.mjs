// 第十轮自检（0.1.11）真实行为回归。TEMP fixtures only。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { persistDesktopAuth } from "../src/desktop-import.mjs"
import { accountLabelOf } from "../src/account-name.mjs"
import { fetchCredits, forwardRequest } from "../src/croli.mjs"
import { checkinToday, isAccountSessionRejected } from "../src/croli-account.mjs"
import { CODES } from "../src/http.mjs"
import { usageWindow } from "../src/quota.mjs"
import { writeInviteCache, buildInviteUrl } from "../src/invite.mjs"
import { CroliPlusPlugin } from "../index.mjs"

function makeJwt(sub, pad = 0) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "none" })}.${b64({ sub, ...(pad ? { pad: "x".repeat(pad) } : {}) })}.sig`
}
const acct = (uid) => ({ key: `csk_${uid}`, uid, metadata: { userId: uid, croliAccessToken: "x.y.z" } })

// -- store B1/B2 --
test("0.1.11：并发 persistDesktopAuth 不再撕裂 auth.json（tmp 名每次唯一）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r11-persist-"))
  const file = join(dir, "auth.json")
  const env = { CROLI_AUTH_FILE: file }
  writeFileSync(file, JSON.stringify({ access_token: makeJwt("u1"), refresh_token: "R0", other: "keep" }), "utf8")
  try {
    const lengths = [100_000, 200_000, 300_000, 400_000]
    for (let round = 0; round < 6; round++) {
      const tokens = lengths.map((n) => makeJwt("u1", n + round))
      const results = await Promise.all(tokens.map((accessToken) =>
        persistDesktopAuth({ accessToken, refreshToken: "R1", expiresAt: 1_900_000_000 }, { env, expectedUid: "u1" })))
      const disk = JSON.parse(readFileSync(file, "utf8"))
      assert.ok(tokens.includes(disk.access_token), `round ${round}: 磁盘 access_token 撕裂/混合`)
      assert.equal(disk.other, "keep")
      assert.ok(results.some(Boolean))
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("0.1.11：persistDesktopAuth 跨账号 expectedUid 不符仍拒写（回归）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r11-uid-"))
  const file = join(dir, "auth.json")
  const env = { CROLI_AUTH_FILE: file }
  writeFileSync(file, JSON.stringify({ access_token: makeJwt("u1") }), "utf8")
  try {
    const ok = await persistDesktopAuth({ accessToken: makeJwt("u2") }, { env, expectedUid: "u2" })
    assert.equal(ok, false)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).access_token, makeJwt("u1"))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("0.1.11：accountLabelOf 非字符串 name 回退 nickname/username", () => {
  assert.equal(accountLabelOf({ name: 42, nickname: "Alice" }), "Alice")
  assert.equal(accountLabelOf({ name: true, username: "bob" }), "bob")
  assert.equal(accountLabelOf({ name: { x: 1 }, nickname: "Carol" }), "Carol")
  assert.equal(accountLabelOf({ name: 13812345678, nickname: "Dave" }), "Dave")
  assert.equal(accountLabelOf({ name: "  ", nickname: "Eve" }), "Eve")
  assert.equal(accountLabelOf({ name: "Frank" }), "Frank")
  assert.equal(accountLabelOf({ name: "iam::12345678" }), "")
  assert.equal(accountLabelOf({ nickname: "Grace" }), "Grace")
})

// -- http BUG-1：fetchJson body 挂死与 fetch 共用超时 signal --
test("0.1.11：fetchJson body 挂死 → 504 upstream_timeout，不再吞成 {} 假成功", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"balance":') // 头到达，body 永不完成
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  try {
    await assert.rejects(
      fetchCredits(acct("r11-hang"), { fetchImpl: (_u, init) => fetch(`http://127.0.0.1:${port}/`, init), timeoutMs: 300 }),
      (e) => e.status === 504 && e.code === CODES.upstreamTimeout,
    )
  } finally { server.closeAllConnections?.(); server.close() }
})

// -- http BUG-2：200 信封鉴权文案分类（invalid_token / 中文）--
test("0.1.11：fetchJson 200 信封 invalid_token/中文登录失效 → 401 session_expired 可自愈", async () => {
  for (const msg of ["invalid_token", "登录已失效，请重新登录", "未登录"]) {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: msg } }), { status: 200, headers: { "content-type": "application/json" } })
    await assert.rejects(fetchCredits(acct("r11-auth"), { fetchImpl }), (e) => e.status === 401 && e.code === CODES.sessionExpired && isAccountSessionRejected(e))
  }
})

test("0.1.11：requestJson 200 信封中文登录失效 → 401 session_expired（两路径同口径）", async () => {
  const fetchImpl = async (url) => String(url).includes("/ops/home")
    ? new Response(JSON.stringify({ code: 401, message: "登录已失效，请重新登录" }), { status: 200, headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 200 })
  await assert.rejects(checkinToday(acct("r11-auth2"), { fetchImpl }), (e) => e.status === 401 && e.code === CODES.sessionExpired && isAccountSessionRejected(e))
})

// -- http BUG-3：单条超大 data 帧跨 chunk 持续流入不误杀 --
test("0.1.11：单条 4MB data 帧跨 chunk（传输 > idleMs）不被误判空闲断流", async () => {
  const enc = new TextEncoder()
  const line = "data: " + JSON.stringify({ choices: [{ delta: { content: "x".repeat(4_000_000) } }] }) + "\n\n"
  const bytes = enc.encode(line)
  const chunkSize = Math.ceil(bytes.length / 8)
  const stream = new ReadableStream({
    async start(c) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        c.enqueue(bytes.slice(i, i + chunkSize))
        await new Promise((r) => setTimeout(r, 60)) // 8×60≈480ms > idleMs 200
      }
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest("https://ds.croli.net/v1/chat/completions", { method: "POST", body: "{}" }, acct("r11-bigline"), { fetchImpl, idleMs: 200, deviceIdentity: null })
  const text = await res.text()
  assert.ok(!text.includes("空闲超时"), "健康大帧流被误杀")
  assert.ok(text.includes("[DONE]"))
})

test("0.1.11：keepalive 注释行仍不续期（对照，真空闲照常断流）", async () => {
  const enc = new TextEncoder()
  let ka
  const stream = new ReadableStream({
    start(c) { ka = setInterval(() => { try { c.enqueue(enc.encode(": keepalive\n\n")) } catch {} }, 15) },
    cancel() { clearInterval(ka) },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest("https://ds.croli.net/v1/chat/completions", { method: "POST", body: "{}" }, acct("r11-ka"), { fetchImpl, idleMs: 150, deviceIdentity: null })
  const text = await res.text()
  assert.match(text, /空闲超时/)
})

// -- assembly A：浏览器登录无 sub 拒绝 --
test("0.1.11：浏览器登录无 sub 会话 JWT 被拒，不造死凭据、不换 Key", async () => {
  const noSub = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({})).toString("base64url")}.sig`
  let relayCalls = 0
  const mockFetch = async (url) => {
    const s = String(url)
    if (s.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: noSub, refresh_token: "R", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })
    relayCalls++
    return new Response(JSON.stringify({ key: "csk_x" }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await CroliPlusPlugin({ magpie: { option: () => undefined, cardActions: false } }, { fetch: mockFetch })
  const method = plugin.auth.methods.find((m) => m.type === "oauth" && String(m.label).includes("浏览器"))
  const flow = await method.authorize()
  try {
    const u = new URL(flow.url)
    const state = u.searchParams.get("state")
    const redirect = u.searchParams.get("redirect_uri")
    await new Promise((resolve) => {
      http.get(`${redirect}?code=test&state=${encodeURIComponent(state)}`, (r) => { r.resume(); r.on("end", resolve) }).on("error", resolve)
    })
    const result = await flow.callback()
    assert.equal(result.type, "failed")
    assert.match(result.error, /账号标识|JWT sub/)
    assert.equal(relayCalls, 0)
  } finally { flow.close?.() }
})

// -- assembly B：invite test-mode 返回含 url 同形状 --
test("0.1.11：invite test-mode 记录含 url（额度卡邀请窗口不再 undefined）", () => {
  const rec = writeInviteCache("r11-invite", { code: "ABCD1234", completedCount: 2, inviterRewardCredits: 5 })
  assert.ok(rec && typeof rec === "object")
  assert.equal(rec.url, buildInviteUrl("ABCD1234"))
  assert.ok(rec.url.includes("code=ABCD1234"))
})

// -- quota F1：纯日期串本地零点 / 字符串 epoch 同口径 --
test("0.1.11：quota 纯日期串按本地零点解释；字符串 epoch 与数字一致", () => {
  const w = usageWindow({ name: "w", used: 0, limit: 10, unit: "积分", resetsAt: "2026-12-12" })
  assert.equal(w.resetsAt, new Date(2026, 11, 12, 0, 0, 0).toISOString())
  const w2 = usageWindow({ name: "w2", used: 0, limit: 10, unit: "积分", resetsAt: "1760000000" })
  assert.equal(w2.resetsAt, new Date(1760000000 * 1000).toISOString())
})