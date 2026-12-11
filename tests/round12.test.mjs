// 第十一轮自检（0.1.12）真实行为回归。TEMP fixtures only。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { createRefreshLock } from "../src/refresh-lock.mjs"
import { guardOf, guardState, takeChatSlot, localDayKey, BACKOFF_CAP_MS } from "../src/guard.mjs"
import { fileOf, writeJson } from "../src/store.mjs"
import { fingerprint } from "../src/credential.mjs"
import { forwardRequest } from "../src/croli.mjs"
import { CODES } from "../src/http.mjs"
import { refreshOAuthToken, startLoopback } from "../src/oauth.mjs"
import { CroliPlusPlugin } from "../index.mjs"
import { BASE } from "../src/context.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const enc = new TextEncoder()
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
function makeJwt(sub, pad = 0) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "none" })}.${b64({ sub, ...(pad ? { pad: "x".repeat(pad) } : {}) })}.sig`
}
const MODEL_IDS = ["DeepSeek-V4.1-Flash", "gpt-6-luna", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.6-luna", "claude-opus-5.5", "claude-sonnet-5", "gemini-4-argon"]
const relayResources = () => ({ resources: [{ sk: "csk_newkey_abcdefghijklmnop", url: BASE, models: MODEL_IDS }] })
const authzOf = (init) => {
  const h = init?.headers
  return String(h?.authorization ?? h?.Authorization ?? (typeof h?.get === "function" ? h.get("authorization") : "") ?? "")
}

// -- store BUG1：refresh-lock inflight 合并的较新优先 --
test("0.1.12：inflight 旧刷新失败时持更新凭据者不陪葬（跑自己的 fn）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let oldReject
  let newCalls = 0
  const oldRun = lock.run("acct", () => new Promise((_, rej) => { oldReject = rej }), { minExpires: 2000 })
  oldRun.catch(() => {})
  const newRun = lock.run("acct", async () => { newCalls++; return { refresh: "NEW", expires: 6000 } }, { minExpires: 5000 })
  oldReject(new Error("invalid_grant"))
  const nv = await newRun
  assert.equal(nv.refresh, "NEW")
  assert.equal(newCalls, 1)
  await assert.rejects(oldRun, /invalid_grant/)
})

test("0.1.12：inflight 旧值更旧时不回放给更新调用方（重取更新一代）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let oldResolve
  let newCalls = 0
  const oldRun = lock.run("acct", () => new Promise((res) => { oldResolve = res }), { minExpires: 2000 })
  const newRun = lock.run("acct", async () => { newCalls++; return { refresh: "NEW", expires: 6000 } }, { minExpires: 5000 })
  oldResolve({ refresh: "OLD", expires: 2000 })
  const nv = await newRun
  assert.equal(nv.refresh, "NEW")
  assert.equal(newCalls, 1)
  await oldRun
})

test("0.1.12：同代 inflight 仍合并去重（对照）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let calls = 0
  let resolve
  const a = lock.run("k", () => new Promise((res) => { resolve = res; calls++ }), { minExpires: 5000 })
  const b = lock.run("k", async () => { calls++; return { refresh: "B", expires: 6000 } }, { minExpires: 5000 })
  resolve({ refresh: "A", expires: 6000 })
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ra.refresh, "A")
  assert.equal(rb.refresh, "A")
  assert.equal(calls, 1)
})

test("0.1.12：多个更新调用方在旧在途失败后仍单飞（不双消耗一次性 token）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let oldReject
  let calls = 0
  const oldRun = lock.run("acct", () => new Promise((_, rej) => { oldReject = rej }), { minExpires: 2000 })
  oldRun.catch(() => {}) // 外层包装 promise 先挂处理器，避免 sleep 期间被判 unhandled rejection
  const fn = async () => { calls++; await sleep(20); return { refresh: "NEW", expires: 6000 } }
  const n1 = lock.run("acct", fn, { minExpires: 5000 })
  const n2 = lock.run("acct", fn, { minExpires: 5000 })
  oldReject(new Error("invalid_grant"))
  const [v1, v2] = await Promise.all([n1, n2])
  assert.equal(v1.refresh, "NEW")
  assert.equal(v2.refresh, "NEW")
  assert.equal(calls, 1, "更新一代 fn 被双跑（一次性 token 双消耗）")
  await assert.rejects(oldRun, /invalid_grant/)
})

// -- store BUG2：guard 远未来 lastSeenAt clamp --
function withTempHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), "croli-r12-home-"))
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

test("0.1.12：guard 远未来 lastSeenAt 被 clamp，跨日预算门不再永久关闭", async () => {
  await withTempHome(async () => {
    const realNow = Date.now
    const start = realNow()
    let offset = 0
    Date.now = () => start + offset
    try {
      const uid = "r12-future"
      const yesterday = localDayKey(start - 86400_000)
      writeJson(fileOf("croli-plus-guard", fingerprint(uid)), { dayCount: 500, dayKey: yesterday, lastSeenAt: start + 10 * 365 * 86400_000 })
      const auth = authUid(uid)
      const g = guardOf(auth)
      assert.ok(g.lastSeenAt <= start + BACKOFF_CAP_MS, `lastSeenAt 未被 clamp：${g.lastSeenAt}`)
      // 推进超过 cap 后跨日预算恢复（永久锁收敛为有界锁）
      offset = BACKOFF_CAP_MS + 60_000
      await takeChatSlot(auth, { minIntervalMs: 0 })
      assert.equal(guardState(auth).dayCount, 1)
    } finally { Date.now = realNow }
  })
})

test("0.1.12：guard 正常 lastSeenAt 跨日立即重置（对照）", async () => {
  await withTempHome(async () => {
    const realNow = Date.now
    const start = realNow()
    Date.now = () => start
    try {
      const uid = "r12-normal"
      const yesterday = localDayKey(start - 86400_000)
      writeJson(fileOf("croli-plus-guard", fingerprint(uid)), { dayCount: 500, dayKey: yesterday, lastSeenAt: start - 1000 })
      const auth = authUid(uid)
      await takeChatSlot(auth, { minIntervalMs: 0 })
      assert.equal(guardState(auth).dayCount, 1)
    } finally { Date.now = realNow }
  })
})

// -- http R11-H1：非 SSE 200 body 超时兜底 + 形状闸 --
// 0.1.15：形状闸 502 现在记 guard 失败（正确），共享 uid 会冷却串扰——每测试独立 uid。
const mkChatAuth = (tag) => ({ key: `csk_r12_${tag}`, uid: `r12_${tag}`, metadata: { userId: `r12_${tag}` } })
const chatBody = JSON.stringify({ model: "m", stream: true, messages: [] })
const chatUrl = "https://ds.croli.net/v1/chat/completions"

test("0.1.12：非 SSE 200 body 挂死 → 504，不放行半死 body 挂死宿主", async () => {
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode('{"partial":')) } }) // 永不 close
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, mkChatAuth("hang"), { fetchImpl, deviceIdentity: null, bodyTimeoutMs: 300 })
  assert.equal(res.status, 504)
  const j = await res.json()
  assert.equal(j.error.code, CODES.upstreamTimeout)
})

test("0.1.12：要流式但上游回空 body/非 JSON → 502 形状闸，不当正文放行", async () => {
  for (const raw of ["", "not json"]) {
    const fetchImpl = async () => new Response(raw, { status: 200, headers: { "content-type": "application/json" } })
    const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, mkChatAuth(`shape_${raw === "" ? "empty" : "text"}`), { fetchImpl, deviceIdentity: null })
    assert.equal(res.status, 502, `raw=${JSON.stringify(raw)}`)
    const j = await res.json()
    assert.equal(j.error.code, CODES.upstreamError)
  }
})

test("0.1.12：健康 completion JSON + stream:true 仍折叠成 SSE（对照）", async () => {
  const completion = { id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }
  const fetchImpl = async () => json(completion)
  const res = await forwardRequest(chatUrl, { method: "POST", body: chatBody }, mkChatAuth("ok"), { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 200)
  assert.match(String(res.headers.get("content-type")), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /chat\.completion\.chunk/)
  assert.match(text, /hi/)
  assert.match(text, /\[DONE\]/)
})

// -- assembly BUG1：oauth refresh_token 定型 --
test("0.1.12：refreshOAuthToken 空/空白 refresh_token 回退入参，非字符串抛错", async () => {
  const mk = (rt) => async () => json({ access_token: "A", expires_in: 3600, ...(rt === undefined ? {} : { refresh_token: rt }) })
  assert.equal((await refreshOAuthToken("R_old", { fetchImpl: mk("") })).refreshToken, "R_old")
  assert.equal((await refreshOAuthToken("R_old", { fetchImpl: mk("   ") })).refreshToken, "R_old")
  assert.equal((await refreshOAuthToken("R_old", { fetchImpl: mk(undefined) })).refreshToken, "R_old")
  assert.equal((await refreshOAuthToken("R_old", { fetchImpl: mk("R_new") })).refreshToken, "R_new")
  await assert.rejects(refreshOAuthToken("R_old", { fetchImpl: mk({ x: 1 }) }), /形状非法/)
})

// -- assembly BUG3：startLoopback listen 窗口内取消不挂起 --
test("0.1.12：startLoopback listen 窗口内 signal 取消 → reject 而非永久挂起", async () => {
  const ctrl = new AbortController()
  const p = startLoopback({ state: "s", signal: ctrl.signal, timeoutMs: 60_000 })
  ctrl.abort()
  const outcome = await Promise.race([
    p.then(() => "resolved", (e) => `rejected:${e.message}`),
    sleep(2000).then(() => "HANG"),
  ])
  assert.match(outcome, /^rejected:.*取消/)
})

// -- assembly BUG4：首聊上报链会话自愈 --
test("0.1.12：首聊上报链 JWT 过期→续期→/ops/home 200→发事件（不再静默丢奖励）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r12-firstchat-"))
  const authFile = join(dir, "auth.json")
  const prevFile = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = authFile
  const oldJwt = makeJwt("u1")
  const newJwt = makeJwt("u1", 1)
  writeFileSync(authFile, JSON.stringify({ access_token: oldJwt, refresh_token: "R1" }), "utf8")
  const orig = globalThis.fetch
  let homeCalls = 0, tokenCalls = 0, events = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/oauth/token")) { tokenCalls++; return json({ access_token: newJwt, refresh_token: "R2", expires_in: 3600 }) }
    if (u.includes("/relay/search")) return json(relayResources())
    if (u.includes("/ops/home")) {
      homeCalls++
      if (homeCalls === 1) return json({ code: 401, message: "登录已失效，请重新登录" })
      return json({ programs: [{ tasks: [{ key: "daily-first-chat", id: "t1", status: "claimable", periodKey: "p1", eventKey: "e", milestones: [{ index: 0, credits: 3, status: "pending" }] }] }] })
    }
    if (u.includes("/ops/events")) { events++; return json({}) }
    if (u.includes("/chat/completions")) return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
    return json({})
  }
  try {
    const plugin = await CroliPlusPlugin({ magpie: { option: (_p, k) => (k === "autoCheckin" ? true : undefined), cardActions: false } }, {})
    const auth = { key: "csk_oldkey", uid: "u1", refresh: "R1", expires: Date.now() - 1000, metadata: { userId: "u1", kind: "croli-gateway-key", croliAccessToken: oldJwt, croliExpiresAt: new Date(Date.now() - 1000).toISOString() } }
    const loader = await plugin.auth.loader(async () => auth)
    const res = await loader.fetch(chatUrl, { method: "POST", body: chatBody })
    await res.text()
    await sleep(300)
    assert.ok(tokenCalls >= 1, "未触发续期")
    assert.ok(homeCalls >= 2, "续期后未重试 /ops/home")
    assert.ok(events >= 1, "首聊事件未发出（奖励丢失）")
  } finally {
    globalThis.fetch = orig
    if (prevFile === undefined) delete process.env.CROLI_AUTH_FILE; else process.env.CROLI_AUTH_FILE = prevFile
    rmSync(dir, { recursive: true, force: true })
  }
})

// -- assembly BUG2：authUsage 邀请链 SWR 缓存命中路径自愈 --
test("0.1.12：authUsage 缓存命中时邀请链仍自愈（recoveredAuth 恒 null 残留）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r12-invite-"))
  const authFile = join(dir, "auth.json")
  const prevFile = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = authFile
  const oldJwt = makeJwt("u2")
  const newJwt = makeJwt("u2", 1)
  writeFileSync(authFile, JSON.stringify({ access_token: oldJwt, refresh_token: "R1" }), "utf8")
  const orig = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/oauth/token")) return json({ access_token: newJwt, refresh_token: "R2", expires_in: 3600 })
    if (u.includes("/relay/search")) return json(relayResources())
    if (u.includes("/credits/balance")) return json({ balance: 100 })
    if (u.includes("/invite/code")) {
      if (authzOf(init).includes(oldJwt)) return json({ code: 401, message: "登录已失效，请重新登录" })
      return json({ code: "ABCD1234", completedCount: 2 })
    }
    if (u.includes("/invite/list")) return json({ items: [] })
    return json({})
  }
  try {
    const plugin = await CroliPlusPlugin({ magpie: { option: (_p, k) => (k === "invite" ? true : undefined), cardActions: false } }, {})
    const auth = { key: "csk_oldkey2", uid: "u2", refresh: "R1", expires: Date.now() - 1000, metadata: { userId: "u2", kind: "croli-gateway-key", croliAccessToken: oldJwt, croliExpiresAt: new Date(Date.now() - 1000).toISOString() } }
    const getAuth = async () => auth
    const call1 = await plugin.auth.usage(getAuth)
    assert.ok(call1.windows.some((w) => String(w.name).startsWith("邀请链接")), "call1 邀请窗口缺失")
    // call2 在 60s 缓存窗口内：credits 缓存命中 → recoveredAuth 恒 null，邀请链须自身自愈
    const call2 = await plugin.auth.usage(getAuth)
    assert.ok(call2.windows.some((w) => String(w.name).startsWith("邀请链接")), "call2 缓存命中邀请窗口静默消失（未自愈）")
  } finally {
    globalThis.fetch = orig
    if (prevFile === undefined) delete process.env.CROLI_AUTH_FILE; else process.env.CROLI_AUTH_FILE = prevFile
    rmSync(dir, { recursive: true, force: true })
  }
})