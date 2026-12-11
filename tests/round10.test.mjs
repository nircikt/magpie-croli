// tests/round10.test.mjs -- 0.1.10 regression: SSE idle watchdog clock-rollback gate,
// refresh-lock clear/in-flight generation guard, guard persisted-shape sanitization,
// first-chat reward finite clamp. TEMP fixtures only.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { forwardRequest } from "../src/croli.mjs"
import { createRefreshLock } from "../src/refresh-lock.mjs"
import { guardOf, guardState, takeChatSlot, noteGuardFailure, localDayKey } from "../src/guard.mjs"
import { recordDailyConversation, checkinToday, refreshAccount, isAccountSessionRejected } from "../src/croli-account.mjs"
import { fileOf, writeJson } from "../src/store.mjs"
import { fingerprint } from "../src/credential.mjs"
import { CODES } from "../src/http.mjs"
import { startLoopback } from "../src/oauth.mjs"
import { CroliPlusPlugin } from "../index.mjs"

const auth = { key: "csk_r10_key", uid: "r10", metadata: { userId: "r10" } }
const realNow = Date.now

// Keepalive-only stream (no data: frames) so the idle budget is the only thing that can end it.
function keepaliveStream() {
  const enc = new TextEncoder()
  let ka
  return new ReadableStream({
    start(c) { ka = setInterval(() => { try { c.enqueue(enc.encode(": keepalive\n\n")) } catch {} }, 15) },
    cancel() { clearInterval(ka) },
  })
}

test("0.1.10：时钟回拨不撑大 SSE 空闲看门狗（回拨后仍在 idleMs 内断流）", async () => {
  const start = realNow()
  let offset = 0
  Date.now = () => 1_000_000 + (realNow() - start) + offset
  const fetchImpl = async () => new Response(keepaliveStream(), { status: 200, headers: { "content-type": "text/event-stream" } })
  let rb
  try {
    const res = await forwardRequest(
      "https://ds.croli.net/v1/chat/completions",
      { method: "POST", body: "{}", headers: {} },
      auth,
      { fetchImpl, idleMs: 150, deviceIdentity: null },
    )
    // Roll the clock back 5s at 60ms: pre-fix this stretched remaining to ~5150ms.
    rb = setTimeout(() => { offset = -5_000 }, 60)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    const deadline = realNow() + 1_000
    let firedAt = null
    while (realNow() < deadline) {
      const { done, value } = await reader.read()
      if (done) break
      if (dec.decode(value).includes("空闲超时")) { firedAt = realNow() - start; break }
    }
    assert.ok(firedAt !== null, "watchdog must fire after clock rollback")
    assert.ok(firedAt < 700, `fired too late: ${firedAt}ms (rollback stretched the idle budget)`)
  } finally {
    clearTimeout(rb)
    Date.now = realNow
  }
})

test("0.1.10：无回拨时看门狗仍按 idleMs 正常触发（对照）", async () => {
  const ctrlAuth = { key: "csk_r10b_key", uid: "r10b", metadata: { userId: "r10b" } }
  const start = realNow()
  Date.now = () => 1_000_000 + (realNow() - start)
  const fetchImpl = async () => new Response(keepaliveStream(), { status: 200, headers: { "content-type": "text/event-stream" } })
  try {
    const res = await forwardRequest(
      "https://ds.croli.net/v1/chat/completions",
      { method: "POST", body: "{}", headers: {} },
      ctrlAuth,
      { fetchImpl, idleMs: 150, deviceIdentity: null },
    )
    const text = await res.text()
    assert.match(text, /空闲超时/)
    assert.ok(realNow() - start < 700)
  } finally {
    Date.now = realNow
  }
})

// -- B1: refresh-lock clear() during in-flight run must not revive the voided value --
test("0.1.10：refresh-lock clear 作废在途刷新后不复活旧凭据", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveOld
  let newCalls = 0
  const oldRun = lock.run("acct", () => new Promise((r) => { resolveOld = r }))
  lock.clear("acct") // void while in flight
  resolveOld({ refresh: "OLD", expires: Date.now() + 3600_000 })
  await oldRun
  const next = await lock.run("acct", async () => { newCalls++; return { refresh: "NEW", expires: Date.now() + 3600_000 } })
  assert.equal(next.refresh, "NEW")
  assert.equal(newCalls, 1)
})

test("0.1.10：refresh-lock settle 后 clear 再 run 仍正常重取（对照）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  await lock.run("acct", async () => ({ refresh: "A", expires: Date.now() + 3600_000 }))
  lock.clear("acct")
  const next = await lock.run("acct", async () => ({ refresh: "B", expires: Date.now() + 3600_000 }))
  assert.equal(next.refresh, "B")
})

// -- B2: guard persisted-shape sanitization --
function withTempHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), "croli-r10-home-"))
  const prevUP = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  return Promise.resolve(fn(dir)).finally(() => {
    if (prevUP === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUP
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  })
}
const authUid = (uid) => ({ key: `csk_${uid}`, uid, metadata: { userId: uid, croliAccessToken: "x.y.z" } })

test("0.1.10：损坏存档 dayCount/backoffMs/banned 被定型，日预算与退避恢复", async () => {
  await withTempHome(async () => {
    const uid = "r10-shape-a"
    writeJson(fileOf("croli-plus-guard", fingerprint(uid)), {
      dayCount: "abc", backoffMs: "abc", banned: "false", chatDone: "false",
      dayKey: "garbage", chatDay: "garbage", cooldownUntil: "x", lastSeenAt: "y",
    })
    const auth = authUid(uid)
    const g = guardOf(auth)
    assert.equal(typeof guardState(auth).dayCount, "number")
    assert.equal(guardState(auth).dayCount, 0)
    assert.equal(g.banned, false)
    assert.equal(g.chatDone, false)
    assert.match(g.dayKey, /^\d{4}-\d{2}-\d{2}$/)
    // backoff sanitized to 0, then a real 429 must produce a finite future cooldown that blocks writes.
    noteGuardFailure(auth, { status: 429 })
    assert.ok(Number.isFinite(g.cooldownUntil) && g.cooldownUntil > Date.now())
    await assert.rejects(takeChatSlot(auth, { minIntervalMs: 0 }), (e) => e.status === 429)
  })
})

test("0.1.10：损坏 dayCount 字符串不再绕过每日 500 预算", async () => {
  await withTempHome(async () => {
    const uid = "r10-shape-b"
    writeJson(fileOf("croli-plus-guard", fingerprint(uid)), { dayCount: "abc" })
    const auth = authUid(uid)
    await takeChatSlot(auth, { minIntervalMs: 0 }) // sanitized 0 -> allowed, becomes 1
    assert.equal(guardState(auth).dayCount, 1)
    // a valid full budget must still block
    const uid2 = "r10-shape-c"
    writeJson(fileOf("croli-plus-guard", fingerprint(uid2)), { dayCount: 500, dayKey: localDayKey() })
    await assert.rejects(takeChatSlot(authUid(uid2), { minIntervalMs: 0 }), (e) => e.status === 429)
  })
})

// -- B3: first-chat claimed reward finite clamp --
function chatFetch(credits) {
  let phase = 0
  const home = (status) => JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status, periodKey: "p1", eventKey: "e", milestones: [{ index: 0, credits, status: status === "claimed" ? "claimed" : "pending" }] }] }] })
  return async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) { phase++; return new Response(home(phase >= 3 ? "claimed" : "claimable"), { status: 200 }) }
    if (u.includes("/ops/events")) return new Response("{}", { status: 200 })
    if (u.includes("/claim")) return new Response("{}", { status: 200 })
    return new Response("{}", { status: 200 })
  }
}

test("0.1.10：首聊 claimed 坏 credits 归 0，不序列化成 null", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = chatFetch("abc")
  try {
    const r = await recordDailyConversation(authUid("r10-reward-a"), "m", { fetchImpl: globalThis.fetch })
    assert.equal(r.status, "claimed")
    assert.equal(r.credit, 0)
    assert.ok(Number.isFinite(r.credit))
    assert.ok(!JSON.stringify(r).includes("null"))
  } finally { globalThis.fetch = orig }
})

test("0.1.10：首聊 claimed 负 credits 归 0；正常 credits 原样（对照）", async () => {
  const orig = globalThis.fetch
  try {
    globalThis.fetch = chatFetch(-5)
    const neg = await recordDailyConversation(authUid("r10-reward-b"), "m", { fetchImpl: globalThis.fetch })
    assert.equal(neg.credit, 0)
    globalThis.fetch = chatFetch(7)
    const ok = await recordDailyConversation(authUid("r10-reward-c"), "m", { fetchImpl: globalThis.fetch })
    assert.equal(ok.credit, 7)
  } finally { globalThis.fetch = orig }
})

test("0.1.10：milestones 非数组坏形状不再抛裸 TypeError", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status: "claimed", periodKey: "p1", milestones: {} }] }] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  try {
    const r = await recordDailyConversation(authUid("r10-ms"), "m", { fetchImpl: globalThis.fetch })
    assert.equal(r.status, "done")
  } finally { globalThis.fetch = orig }
})

// -- 装配层：options.fetch 接线 / GET Request 空 body / 零内容帧不计对话 --
const mkPlugin = (opts = {}) => CroliPlusPlugin({ magpie: { option: (_p, k) => opts[k], cardActions: false } }, {})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("0.1.10：options.fetch 被接线到出站，不再绕过宿主注入 fetch", async () => {
  const orig = globalThis.fetch
  const calls = []
  const spy = async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }) }
  globalThis.fetch = async () => { throw new Error("global fetch must not be used") }
  try {
    const plugin = await CroliPlusPlugin({ magpie: { option: () => undefined, cardActions: false } }, { fetch: spy })
    const auth = { key: "csk_wire", uid: "wire", metadata: { userId: "wire" } }
    const loader = await plugin.auth.loader(async () => auth)
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    assert.equal(res.status, 200)
    assert.ok(calls.some((u) => u.includes("/chat/completions")))
  } finally { globalThis.fetch = orig }
})

test("0.1.10：GET/HEAD Request 空 body 归一 undefined，不再 503", async () => {
  const auth = { key: "csk_get", uid: "get", metadata: { userId: "get" } }
  for (const method of ["GET", "HEAD"]) {
    const req = new Request("https://ds.croli.net/v1/models", { method })
    let captured
    const fetchImpl = async (_url, init) => { captured = init.body; return new Response("{}", { status: 200 }) }
    const res = await forwardRequest(req, undefined, auth, { fetchImpl, deviceIdentity: null })
    assert.equal(res.status, 200)
    assert.equal(captured, undefined)
  }
})

function opsMock(counter, sseBody) {
  return async (url, init) => {
    const u = String(url)
    if (u.includes("/chat/completions")) return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
    if (u.includes("/ops/events")) { counter.events++; return new Response("{}", { status: 200 }) }
    if (u.includes("/ops/home")) return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status: "claimable", periodKey: "p1", eventKey: "e", milestones: [{ index: 0, credits: 5, status: "pending" }] }] }] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
}

test("0.1.10：role-only/usage-only 零内容帧不合成首聊事件", async () => {
  const orig = globalThis.fetch
  const counter = { events: 0 }
  const sse = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":1}}\n\ndata: [DONE]\n\n'
  globalThis.fetch = opsMock(counter, sse)
  try {
    const plugin = await mkPlugin({ autoCheckin: true })
    const auth = { key: "csk_zero", uid: "r10-zero", metadata: { userId: "r10-zero", croliAccessToken: "x.y.z" } }
    const loader = await plugin.auth.loader(async () => auth)
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    await res.text()
    await sleep(200)
    assert.equal(counter.events, 0)
  } finally { globalThis.fetch = orig }
})

test("0.1.10：真实内容帧才合成首聊事件（对照）", async () => {
  const orig = globalThis.fetch
  const counter = { events: 0 }
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
  globalThis.fetch = opsMock(counter, sse)
  try {
    const plugin = await mkPlugin({ autoCheckin: true })
    const auth = { key: "csk_real", uid: "r10-real", metadata: { userId: "r10-real", croliAccessToken: "x.y.z" } }
    const loader = await plugin.auth.loader(async () => auth)
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    await res.text()
    await sleep(200)
    assert.equal(counter.events, 1)
  } finally { globalThis.fetch = orig }
})

test("0.1.10：GET /v1/models 非对话响应不合成首聊事件", async () => {
  const orig = globalThis.fetch
  const counter = { events: 0 }
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/events")) { counter.events++; return new Response("{}", { status: 200 }) }
    return new Response(JSON.stringify({ object: "list", data: [{ id: "m" }] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const plugin = await mkPlugin({ autoCheckin: true })
    const auth = { key: "csk_models", uid: "r10-models", metadata: { userId: "r10-models", croliAccessToken: "x.y.z" } }
    const loader = await plugin.auth.loader(async () => auth)
    const res = await loader.fetch("https://ds.croli.net/v1/models", { method: "GET" })
    await res.text()
    await sleep(200)
    assert.equal(counter.events, 0)
  } finally { globalThis.fetch = orig }
})

test("0.1.10：>1MB 完整 data 帧流不被误判空闲断流", async () => {
  const auth = { key: "csk_big", uid: "big", metadata: { userId: "big" } }
  const frame = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n'
  const big = frame.repeat(30000) // ~1.3MB 单 chunk，全是完整帧
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(big))
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest("https://ds.croli.net/v1/chat/completions", { method: "POST", body: "{}" }, auth, { fetchImpl, idleMs: 200, deviceIdentity: null })
  const text = await res.text()
  assert.ok(!text.includes("空闲超时"))
  assert.ok(text.includes("[DONE]"))
})

// -- 凭据/账户：先验身份再轮换 / 裸 401 自愈 / refresh-lock minExpires --
test("0.1.10：缺 userId 时续期先抛错，不消耗一次性 refresh_token", async () => {
  let calls = 0
  const auth = { key: "csk_noid", refresh: "R1", metadata: {} }
  await assert.rejects(
    refreshAccount(auth, { fetchImpl: async () => { calls++; return new Response("{}", { status: 200 }) } }),
    (e) => e.status === 401,
  )
  assert.equal(calls, 0)
})

test("0.1.10：账户接口裸 401 空 body 归一 session_expired 可自愈", async () => {
  const auth = { key: "csk_401", uid: "r10-401", metadata: { userId: "r10-401", croliAccessToken: "x.y.z" } }
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return new Response(JSON.stringify({ programs: [{ tasks: [{ key: "daily-checkin", id: "t1", status: "claimable", milestones: [] }] }] }), { status: 200 })
    return new Response("", { status: 401 })
  }
  await assert.rejects(checkinToday(auth, { fetchImpl }), (e) => e.status === 401 && e.code === CODES.sessionExpired && isAccountSessionRejected(e))
})

test("0.1.10：refresh-lock 传入更新 expires 时跳过旧回放", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  await lock.run("k", async () => ({ refresh: "A", expires: Date.now() + 1000 }))
  let calls = 0
  const v = await lock.run("k", async () => { calls++; return { refresh: "B", expires: Date.now() + 3600_000 } }, { minExpires: Date.now() + 3600_000 })
  assert.equal(v.refresh, "B")
  assert.equal(calls, 1)
})

// -- OAuth loopback：畸形请求目标不崩 / close 收尾 settle --
test("0.1.10：loopback 畸形请求目标回 400 不崩，close() settle wait()", async () => {
  const lb = await startLoopback({ state: "s", timeoutMs: 60_000 })
  const port = new URL(lb.redirectUri).port
  await new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "//[" }, (resp) => { resp.resume(); resp.on("end", resolve) })
    req.on("error", resolve)
    setTimeout(resolve, 1000).unref?.()
  })
  lb.close()
  await assert.rejects(lb.wait(), /取消/)
})
