// tests/round9.test.mjs -- 0.1.9 regression:
// desktop-auth ownership guard, Request.signal cancellation, idle-vs-network wording,
// plus state/quota regressions from the eighth audit round. TEMP files only.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { persistDesktopAuth } from "../src/desktop-import.mjs"
import { refreshAccount, recordDailyConversation, fetchOpsHome, checkinToday } from "../src/croli-account.mjs"
import { forwardRequest } from "../src/croli.mjs"
import { guardOf, noteGuardFailure, assertGuardAllowed } from "../src/guard.mjs"
import { createUsageCache } from "../src/usage-cache.mjs"
import { CroliPlusPlugin } from "../index.mjs"

const sleep = (ms) => new Promise((s) => setTimeout(s, ms))
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (sub) => `eyJhbGciOiJFUzI1NiJ9.${b64u({ sub })}.${b64u({ sig: "x" })}`
const subOf = (t) => JSON.parse(Buffer.from(String(t).split(".")[1], "base64url").toString("utf8")).sub
const authOf = (id) => ({ key: `csk_test_key_${id}`, uid: id, metadata: { userId: id, croliAccessToken: "x.y.z" } })
const homeBody = (s) => JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status: s, periodKey: "p1", eventKey: "e", milestones: [{ index: 0, credits: 5 }] }] }] })
const homeOf = (key, s = "pending", periodKey = "constant") => JSON.stringify({ programs: [{ tasks: [{ key, id: "t1", status: s, periodKey, eventKey: "e", milestones: [{ index: 0, credits: 5 }] }] }] })

function tempAuth(doc) {
  const dir = mkdtempSync(join(tmpdir(), "croli-r9-"))
  const file = join(dir, "auth.json")
  writeFileSync(file, JSON.stringify(doc, null, 2), "utf8")
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// -- persistDesktopAuth expectedUid --
test("0.1.9：persistDesktopAuth expectedUid 不符时返回 false 且不写", async () => {
  const t = tempAuth({ access_token: jwt("user-B"), refresh_token: "refresh-B", expires_at: 4102444800, marker: "B-KEEP" })
  try {
    const ok = await persistDesktopAuth(
      { accessToken: jwt("user-A"), refreshToken: "refresh-A", expiresAt: 4102444801 },
      { env: { CROLI_AUTH_FILE: t.file }, platform: "win32", expectedUid: "user-A" },
    )
    assert.equal(ok, false)
    const after = JSON.parse(readFileSync(t.file, "utf8"))
    assert.equal(subOf(after.access_token), "user-B")
    assert.equal(after.refresh_token, "refresh-B")
    assert.equal(after.marker, "B-KEEP")
  } finally { t.cleanup() }
})

test("0.1.9：persistDesktopAuth 同账号仍正常轮换写回并保留其它字段", async () => {
  const t = tempAuth({ access_token: jwt("user-A"), refresh_token: "refresh-A-old", expires_at: 4102444800, marker: "A-KEEP" })
  try {
    const ok = await persistDesktopAuth(
      { accessToken: jwt("user-A"), refreshToken: "refresh-A-new", expiresAt: 4102444801 },
      { env: { CROLI_AUTH_FILE: t.file }, platform: "win32", expectedUid: "user-A" },
    )
    assert.equal(ok, true)
    const after = JSON.parse(readFileSync(t.file, "utf8"))
    assert.equal(subOf(after.access_token), "user-A")
    assert.equal(after.refresh_token, "refresh-A-new")
    assert.equal(after.expires_at, 4102444801)
    assert.equal(after.marker, "A-KEEP")
  } finally { t.cleanup() }
})

test("0.1.9：refreshAccount 续期 A 不覆盖本机 B 的登录文件", async () => {
  const t = tempAuth({ access_token: jwt("user-B"), refresh_token: "refresh-B", expires_at: 4102444800, marker: "B-KEEP" })
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: jwt("user-A"), refresh_token: "refresh-A-new", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.includes("/relay/api/relay/search")) {
      return new Response(JSON.stringify({ resources: [{ sk: "csk_new_a", url: "https://ds.croli.net/v1", models: ["gpt-6-luna"] }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 200 })
  }
  try {
    const out = await refreshAccount({ ...authOf("user-A"), refresh: "refresh-A-old" }, { fetchImpl, env: { CROLI_AUTH_FILE: t.file }, platform: "win32" })
    assert.equal(out.key, "csk_new_a")
    const after = JSON.parse(readFileSync(t.file, "utf8"))
    assert.equal(subOf(after.access_token), "user-B", "A 续期覆盖了 B 的会话")
    assert.equal(after.refresh_token, "refresh-B")
    assert.equal(after.marker, "B-KEEP")
  } finally { t.cleanup() }
})

// -- trackConversation covers Request.signal --
async function cancelScenario(uid, useInitSignal) {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const loader = await plugin.auth.loader(async () => authOf(uid))
  let opsHome = 0
  const ref = {}
  const stream = new ReadableStream({
    start(c) { ref.push = () => { try { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')) } catch {} } },
    cancel() {},
  })
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) { opsHome++; return new Response(homeBody("done"), { status: 200 }) }
    if (u.includes("/chat/completions")) return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    return new Response("{}", { status: 200 })
  }
  try {
    const ac = new AbortController()
    const body = JSON.stringify({ model: "m", stream: true, messages: [] })
    ref.push()
    let res
    if (useInitSignal) {
      res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body, headers: { "content-type": "application/json" }, signal: ac.signal })
    } else {
      const req = new Request("https://ds.croli.net/v1/chat/completions", { method: "POST", body, headers: { "content-type": "application/json" }, signal: ac.signal })
      res = await loader.fetch(req, undefined)
    }
    const reader = res.body.getReader()
    await reader.read()
    ac.abort()
    await sleep(300)
    return opsHome
  } finally { globalThis.fetch = orig }
}

test("0.1.9：Request 形态携带 signal 取消后不报首聊", async () => {
  assert.equal(await cancelScenario("r9-req-cancel", false), 0)
})

test("0.1.9：init 形态携带 signal 取消后仍不报首聊（对照）", async () => {
  assert.equal(await cancelScenario("r9-init-cancel", true), 0)
})

test("0.1.9：Request 形态正常完成仍上报一次（不误伤）", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const loader = await plugin.auth.loader(async () => authOf("r9-req-ok"))
  let events = 0
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return new Response(homeBody(events ? "claimed" : "claimable"), { status: 200 })
    if (u.includes("/ops/events")) { events++; return new Response('{"ok":true}', { status: 200 }) }
    if (u.includes("/claim")) return new Response('{"ok":true}', { status: 200 })
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const req = new Request("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", stream: true, messages: [] }), headers: { "content-type": "application/json" } })
    const res = await loader.fetch(req, undefined)
    await res.text()
    await sleep(200)
    assert.equal(events, 1)
  } finally { globalThis.fetch = orig }
})

// -- C4 idle timeout vs real read error wording --
test("0.1.9：C4 真空闲超时文案为空闲超时，不误报网络中断", async () => {
  const never = new ReadableStream({ start() {} })
  const fetchImpl = async () => new Response(never, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest(
    "https://ds.croli.net/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "m", stream: true }), headers: {} },
    authOf("r9-idle"),
    { fetchImpl, idleMs: 120, deviceIdentity: null },
  )
  const text = await res.text()
  assert.match(text, /空闲超时/)
  assert.doesNotMatch(text, /网络错误|连接被重置/)
  assert.match(text, /stream_idle_timeout/)
})

test("0.1.9：C4 真实 read 拒绝文案仍为网络中断", async () => {
  const errStream = new ReadableStream({ start(c) { queueMicrotask(() => { try { c.error(new Error("socket reset")) } catch {} }) } })
  const fetchImpl = async () => new Response(errStream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest(
    "https://ds.croli.net/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "m", stream: true }), headers: {} },
    authOf("r9-net"),
    { fetchImpl, idleMs: 5000, deviceIdentity: null },
  )
  const text = await res.text()
  assert.match(text, /网络错误|连接被重置/)
  assert.doesNotMatch(text, /空闲超时/)
  assert.match(text, /stream_idle_timeout/)
})

// -- state/quota regressions from the eighth audit --
test("r9: synchronous quota failure expires and retries", async () => {
  let t = 0, calls = 0
  const cache = createUsageCache({ failTtlMs: 5, now: () => t })
  await assert.rejects(cache.read("k", () => { calls++; throw Error("SYNC_FAIL") }), /SYNC_FAIL/)
  await assert.rejects(cache.read("k", () => 99), /SYNC_FAIL/)
  t = 100
  assert.equal(await cache.read("k", () => { calls++; return 42 }), 42)
  assert.equal(calls, 2)
})

test("r9: stale quota returns immediately while one refresh remains pending", async () => {
  let t = 0, calls = 0, finish
  const cache = createUsageCache({ ttlMs: 5, now: () => t })
  await cache.read("k", () => 100)
  t = 100
  const loader = () => { calls++; return new Promise((r) => { finish = r }) }
  assert.deepEqual(await Promise.all([cache.read("k", loader, { timeoutMs: 10 }), cache.read("k", loader, { timeoutMs: 10 })]), [100, 100])
  assert.equal(calls, 1)
  finish(200)
  await new Promise((r) => setImmediate(r))
  assert.equal(await cache.read("k", () => 999), 200)
})

test("r9: stale quota synchronous background failure retains last good", async () => {
  let t = 0
  const cache = createUsageCache({ ttlMs: 5, failTtlMs: 5, now: () => t })
  await cache.read("k", () => 100)
  t = 100
  assert.equal(await cache.read("k", () => { throw Error("background") }), 100)
  await new Promise((r) => setImmediate(r))
  assert.equal(await cache.read("k", () => 999), 100)
  t = 200
  assert.equal(await cache.read("k", () => 200), 100)
  await new Promise((r) => setImmediate(r))
  assert.equal(await cache.read("k", () => 999), 200)
})

test("r9: successful read does not clear write cooldown", async () => {
  for (const status of [429, 503]) {
    const auth = authOf(`read-${status}`)
    noteGuardFailure(auth, { status })
    const before = guardOf(auth).cooldownUntil
    await fetchOpsHome(auth, { fetchImpl: async () => new Response(homeOf("daily-first-chat"), { status: 200 }) })
    assert.equal(guardOf(auth).cooldownUntil, before)
    assert.throws(() => assertGuardAllowed(auth), (e) => e.status === 429)
  }
})

test("r9: checkin read cannot bypass write cooldown", async () => {
  const auth = authOf("checkin")
  noteGuardFailure(auth, { status: 429 })
  let posts = 0
  const fetchImpl = async (_, init) => {
    if (init?.method === "POST") posts++
    return new Response(homeOf("daily-checkin"), { status: 200 })
  }
  await checkinToday(auth, { fetchImpl }).catch(() => {})
  assert.equal(posts, 0)
  assert.throws(() => assertGuardAllowed(auth), (e) => e.status === 429)
})

test("r9: first-chat rollback preserves completed day; forward day posts once", async () => {
  const originalNow = Date.now
  let t = originalNow(), events = 0
  Date.now = () => t
  const auth = authOf("rollback")
  const fetchImpl = async (url) => {
    if (String(url).includes("/ops/events")) { events++; return new Response("{}", { status: 200 }) }
    return new Response(homeOf("daily-first-chat"), { status: 200 })
  }
  try {
    assert.equal((await recordDailyConversation(auth, "m", { fetchImpl })).status, "reported")
    const day = guardOf(auth).chatDay
    t -= 86_400_000
    assert.equal((await recordDailyConversation(auth, "m", { fetchImpl })).status, "done")
    assert.equal(guardOf(auth).chatDay, day)
    t += 86_400_000
    await recordDailyConversation(auth, "m", { fetchImpl })
    assert.equal(events, 1)
    t += 86_400_000
    await recordDailyConversation(auth, "m", { fetchImpl })
    assert.equal(events, 2)
  } finally { Date.now = originalNow }
})
