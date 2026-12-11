// tests/round8.test.mjs —— 第八轮（0.1.8）回归：时钟回拨横切、usage-cache 闪烁/代数、
// 零内容流不上报、并发首聊单链、C5 较新合并、errorText 解包、stream_options 数组、invite 门控
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { guardOf, noteGuardFailure, assertGuardAllowed, takeChatSlot, localDayKey } from "../src/guard.mjs"
import { createUsageCache } from "../src/usage-cache.mjs"
import { createRefreshLock } from "../src/refresh-lock.mjs"
import { rewriteJsonBody, ensureStreamUsage, stripModelPrefix } from "../src/request-rewrite.mjs"
import { withAccountSessionRecovery, recordDailyConversation } from "../src/croli-account.mjs"
import { errorText, CODES } from "../src/http.mjs"
import { writeInviteCache } from "../src/invite.mjs"
import { cacheDir } from "../src/store.mjs"
import { CroliPlusPlugin } from "../index.mjs"

const authOf = (id) => ({ access: `csk_test_key_${id}`, uid: id, metadata: { userId: id, croliAccessToken: "x.y.z" } })
const sleep = (ms) => new Promise((s) => setTimeout(s, ms))
const realNow = Date.now

test("0.1.8：冷却被回拨后 clamp 到 cap，不锁 N 小时", () => {
  const auth = authOf("r8-cd")
  const T = realNow()
  Date.now = () => T
  try {
    noteGuardFailure(auth, { status: 429 })
    Date.now = () => T - 7200_000
    assert.throws(() => assertGuardAllowed(auth), (e) => e.status === 429)
    Date.now = () => T - 7200_000 + 16 * 60_000
    assertGuardAllowed(auth) // 旧代码此处仍锁 2h
  } finally {
    Date.now = realNow
  }
})

test("0.1.8：滑窗未来时间戳不占格，回拨后不全锁", async () => {
  const auth = authOf("r8-win")
  const T = realNow()
  Date.now = () => T
  try {
    guardOf(auth).window = Array.from({ length: 20 }, () => T)
    Date.now = () => T - 7200_000
    await takeChatSlot(auth)
  } finally {
    Date.now = realNow
  }
})

test("0.1.8：回拨跨日不清日预算（防双花）", async () => {
  const auth = authOf("r8-day")
  const T = realNow()
  Date.now = () => T
  try {
    const g = guardOf(auth)
    g.dayKey = localDayKey(T)
    g.dayCount = 500
    Date.now = () => T - 26 * 3600_000
    await assert.rejects(takeChatSlot(auth), (e) => e.status === 429 && /预算/.test(e.message))
  } finally {
    Date.now = realNow
  }
})

test("0.1.8：failTtl 冷却期有 lastGood 回退旧值，不闪烁抛错", async () => {
  let t = 0
  const c = createUsageCache({ ttlMs: 100, failTtlMs: 5000, now: () => t })
  await c.read("u", async () => ({ balance: 100 }))
  t = 200
  const r1 = await c.read("u", async () => { throw new Error("boom") })
  assert.equal(r1.balance, 100)
  t = 300
  const r2 = await c.read("u", async () => ({ balance: 999 }))
  assert.equal(r2.balance, 100)
  t = 6000
  const r3 = await c.read("u", async () => { throw new Error("boom2") })
  assert.equal(r3.balance, 100)
})

test("0.1.8：clear 撞 pending 后旧 load settle 不覆盖新值（代数闸）", async () => {
  const c = createUsageCache({ ttlMs: 60_000, failTtlMs: 5000 })
  let resolveA
  const p1 = c.read("u", () => new Promise((r) => { resolveA = r }), { timeoutMs: 50 }).catch(() => "timeout")
  await sleep(10)
  c.clear("u")
  const p2 = await c.read("u", async () => 200)
  assert.equal(p2, 200)
  resolveA(100)
  await p1
  await sleep(10)
  const r = await c.read("u", async () => 999)
  assert.equal(r, 200, "旧 load 的 100 覆盖了新值 200")
})

test("0.1.8：usage-cache 回拨后 ok 条目视同过期，重新 load", async () => {
  let t = 1_000_000
  const c = createUsageCache({ ttlMs: 60_000, now: () => t })
  await c.read("u", async () => 100)
  t = 1_000_000 - 7200_000
  let calls = 0
  const r = await c.read("u", async () => { calls++; return 42 })
  assert.equal(r, 100, "SWR returns last good while refreshing")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await c.read("u", async () => 999), 42)
  assert.equal(calls, 1)
})

test("0.1.8：refresh-lock 回拨后不再回放旧凭据", async () => {
  let t = 1_000_000
  const lock = createRefreshLock({ replayMs: 60_000, now: () => t })
  let n = 0
  const fn = async () => { n++; return { expires: t + 3600_000 } }
  await lock.run("k", fn)
  t = 1_000_000 - 7200_000
  await lock.run("k", fn)
  assert.equal(n, 2)
})

test("0.1.8：stream_options 数组不再丢 include_usage", () => {
  const out = JSON.parse(rewriteJsonBody(JSON.stringify({ stream: true, stream_options: [1, 2] }), [ensureStreamUsage]))
  assert.equal(out.stream_options.include_usage, true)
})

test("0.1.8：model 剥前缀后空串不写回", () => {
  const out = JSON.parse(rewriteJsonBody(JSON.stringify({ model: "croli/" }), [stripModelPrefix("croli")]))
  assert.equal(out.model, "croli/")
})

const homeBody = (s) => JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status: s, periodKey: "p1", eventKey: "e", milestones: [{ index: 0, credits: 5 }] }] }] })

test("0.1.8：零内容失败流（连接重置）不合成首聊事件", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const auth = authOf("r8-zero")
  const loader = await plugin.auth.loader(async () => auth)
  let events = 0
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return new Response(homeBody("claimable"), { status: 200 })
    if (u.includes("/ops/events")) { events++; return new Response('{"ok":true}', { status: 200 }) }
    if (u.includes("/claim")) return new Response('{"ok":true}', { status: 200 })
    return new Response(new ReadableStream({ start(c) { c.error(new Error("reset before data")) } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    await res.text()
    await sleep(200)
    assert.equal(events, 0, "零内容流触发了首聊上报")
  } finally {
    globalThis.fetch = orig
  }
})

test("0.1.8：有真实内容帧仍上报一次（回归不误伤）", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const auth = authOf("r8-real")
  const loader = await plugin.auth.loader(async () => auth)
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
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    await res.text()
    await sleep(200)
    assert.equal(events, 1)
  } finally {
    globalThis.fetch = orig
  }
})

test("0.1.8：并发首聊合并单链，events 只发一次", async () => {
  const auth = authOf("r8-conc")
  let events = 0
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return new Response(homeBody(events ? "claimed" : "claimable"), { status: 200 })
    if (u.includes("/ops/events")) { events++; return new Response('{"ok":true}', { status: 200 }) }
    if (u.includes("/claim")) return new Response('{"ok":true}', { status: 200 })
    throw new Error("unexpected " + u)
  }
  const [a, b] = await Promise.all([recordDailyConversation(auth, "m", { fetchImpl }), recordDailyConversation(auth, "m", { fetchImpl })])
  assert.equal(events, 1)
  assert.equal(a.status, b.status)
})

test("0.1.8（C5）：renewed 比 auth 旧时合并保留较新凭据", async () => {
  const authNew = { ...authOf("r8-c5"), access: "csk_NEW", expires: realNow() + 3600_000 }
  const authOld = { ...authOf("r8-c5"), access: "csk_OLD", expires: realNow() - 1000 }
  let seen = []
  const op = async (a) => {
    seen.push(a.access)
    if (seen.length === 1) throw Object.assign(new Error("unauthenticated"), { status: 401, code: CODES.sessionExpired })
    return "ok"
  }
  const r = await withAccountSessionRecovery(authNew, op, { renew: async () => authOld })
  assert.equal(r.value, "ok")
  assert.deepEqual(seen, ["csk_NEW", "csk_NEW"])
})

test("0.1.8：errorText 解包 OpenAI 信封，不塞裸 JSON", () => {
  assert.equal(errorText({ error: { message: "boom" } }), "boom")
})

test("0.1.8：测试进程 writeInviteCache 不写真实缓存", () => {
  const before = readdirSync(cacheDir()).filter((n) => n.includes("invite")).length
  const rec = writeInviteCache("r8-invite-gate", { code: "ABCD1234", completedCount: 2 })
  assert.equal(rec.code, "ABCD1234")
  const after = readdirSync(cacheDir()).filter((n) => n.includes("invite")).length
  assert.equal(after, before)
})