// 第十二轮自检（0.1.13）真实行为回归。TEMP fixtures only。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { createRefreshLock } from "../src/refresh-lock.mjs"
import { checkinToday, refreshAccount, ensureInvite } from "../src/croli-account.mjs"
import { refreshOAuthToken } from "../src/oauth.mjs"
import { forwardRequest } from "../src/croli.mjs"
import { CODES } from "../src/http.mjs"
import { BASE } from "../src/context.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
function makeJwt(sub, pad = 0) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "none" })}.${b64({ sub, ...(pad ? { pad: "x".repeat(pad) } : {}) })}.sig`
}
const MODEL_IDS = ["DeepSeek-V4.1-Flash", "gpt-6-luna", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.6-luna", "claude-opus-5.5", "claude-sonnet-5", "gemini-4-argon"]
const relayResources = () => ({ resources: [{ sk: "csk_newkey_abcdefghijklmnop", url: BASE, models: MODEL_IDS }] })
const acctAuth = (uid, jwt) => ({ key: `csk_${uid}`, uid, refresh: "rt-old", expires: Date.now() - 1000, metadata: { userId: uid, kind: "croli-gateway-key", croliAccessToken: jwt, croliExpiresAt: new Date(Date.now() - 1000).toISOString() } })

// -- 0.1.12 较新优先路径的在途覆盖：旧代 finally 不得抹掉新代在途 --
test("0.1.13：旧代 finally 只删自己的在途（新代覆盖后后来者仍单飞，不双消耗）", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let oldReject
  const oldRun = lock.run("k", () => new Promise((_, rej) => { oldReject = rej }), { minExpires: 2000 })
  oldRun.catch(() => {})
  let callsA = 0, callsB = 0, callsC = 0
  const a = lock.run("k", async () => { callsA++; await sleep(60); return { refresh: "A", expires: 3000 } }, { minExpires: 3000 })
  const b = lock.run("k", async () => { callsB++; await sleep(120); return { refresh: "B", expires: 6000 } }, { minExpires: 5000 })
  oldReject(new Error("invalid_grant"))
  await sleep(80) // A 已完成触发 finally；B 仍在途
  const c = lock.run("k", async () => { callsC++; return { refresh: "C", expires: 6000 } }, { minExpires: 5000 })
  const [va, vb, vc] = await Promise.all([a, b, c])
  assert.equal(va.refresh, "A")
  assert.equal(vb.refresh, "B")
  assert.equal(vc.refresh, "B", "C 未加入 B 在途（旧代 finally 抹掉新代在途）")
  assert.equal(callsA, 1)
  assert.equal(callsB, 1)
  assert.equal(callsC, 0, "C 双消耗了 B 一代的一次性 token")
})

// -- r12-account BUG1：ops/home 形状闸 --
test("0.1.13：ops/home 坏形状抛 502 有形状错误（不裸 TypeError、不假报没有任务）", async () => {
  const uid = "r13-home-shape"
  const auth = acctAuth(uid, makeJwt(uid))
  const badBodies = [
    { programs: {} }, { programs: 42 },
    { programs: [{ tasks: {} }] }, { programs: [{ tasks: 42 }] },
    [],
  ]
  for (const body of badBodies) {
    const fetchImpl = async (url) => String(url).includes("/ops/home") ? json(body) : json({ creditsAwarded: 5 })
    await assert.rejects(
      checkinToday(auth, { fetchImpl }),
      (e) => e.status === 502 && e.code === CODES.upstreamError,
      `body=${JSON.stringify(body)} 未归一 502`,
    )
  }
  // HTML 挑战页 → {_text}
  const htmlFetch = async (url) => String(url).includes("/ops/home") ? new Response("<html>challenge</html>", { status: 200, headers: { "content-type": "text/html" } }) : json({ creditsAwarded: 5 })
  await assert.rejects(checkinToday(auth, { fetchImpl: htmlFetch }), (e) => e.status === 502 && e.code === CODES.upstreamError)
  // 对照：programs:null 合法无任务；良形任务正常 claimed
  const nullFetch = async (url) => String(url).includes("/ops/home") ? json({ programs: null }) : json({ creditsAwarded: 5 })
  assert.equal((await checkinToday(auth, { fetchImpl: nullFetch })).outcome, "ineligible")
  const goodFetch = async (url) => {
    const u = String(url)
    if (u.includes("/ops/home")) return json({ programs: [{ tasks: [{ key: "daily-checkin", id: "t1", status: "pending", milestones: [{ index: 0, credits: 5, status: "pending" }] }] }] })
    if (u.includes("/ops/checkin")) return json({ creditsAwarded: 5, streak: { current: 1 } })
    return json({})
  }
  const good = await checkinToday(auth, { fetchImpl: goodFetch })
  assert.equal(good.outcome, "claimed")
  assert.equal(good.credit, 5)
})

// -- r12-account BUG2：续期响应坏 access_token 归 502 + 磁盘血缘止损写回 --
test("0.1.13：续期响应非 JWT/无 sub → 502（非 409），血缘匹配时写回轮换 refresh_token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r13-refresh-"))
  const authFile = join(dir, "auth.json")
  const prevFile = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = authFile
  try {
    const uid = "r13-refresh"
    const oldJwt = makeJwt(uid)
    const disk0 = { access_token: oldJwt, refresh_token: "rt-old", expires_at: Math.floor(Date.now() / 1000) + 3600, extra: "keep" }
    // case A：非 JWT access_token
    writeFileSync(authFile, JSON.stringify(disk0), "utf8")
    const badFetch = async (url) => String(url).includes("/oauth/token") ? json({ access_token: "not-a-jwt", refresh_token: "rt-new", expires_in: 3600 }) : json(relayResources())
    await assert.rejects(
      refreshAccount(acctAuth(uid, oldJwt), { fetchImpl: badFetch, env: { ...process.env, CROLI_AUTH_FILE: authFile } }),
      (e) => e.status === 502 && e.code === CODES.upstreamError,
    )
    const diskA = JSON.parse(readFileSync(authFile, "utf8"))
    assert.equal(diskA.refresh_token, "rt-new", "轮换 refresh_token 未写回（官方客户端无法自愈）")
    assert.equal(diskA.access_token, oldJwt, "垃圾 access_token 不得落盘")
    assert.equal(diskA.extra, "keep", "其它字段须保留")
    // case B：JWT 无 sub
    writeFileSync(authFile, JSON.stringify(disk0), "utf8")
    const noSubJwt = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ foo: 1 })).toString("base64url")}.sig`
    const noSubFetch = async (url) => String(url).includes("/oauth/token") ? json({ access_token: noSubJwt, refresh_token: "rt-new", expires_in: 3600 }) : json(relayResources())
    await assert.rejects(refreshAccount(acctAuth(uid, oldJwt), { fetchImpl: noSubFetch, env: { ...process.env, CROLI_AUTH_FILE: authFile } }), (e) => e.status === 502)
    assert.equal(JSON.parse(readFileSync(authFile, "utf8")).refresh_token, "rt-new")
    // case C：真跨账号 sub → 仍 409，不写回
    writeFileSync(authFile, JSON.stringify(disk0), "utf8")
    const crossFetch = async (url) => String(url).includes("/oauth/token") ? json({ access_token: makeJwt("other-user"), refresh_token: "rt-new", expires_in: 3600 }) : json(relayResources())
    await assert.rejects(refreshAccount(acctAuth(uid, oldJwt), { fetchImpl: crossFetch, env: { ...process.env, CROLI_AUTH_FILE: authFile } }), (e) => e.status === 409)
    assert.equal(JSON.parse(readFileSync(authFile, "utf8")).refresh_token, "rt-old", "跨账号不得写回")
    // case D：良形同 sub → 成功轮换
    writeFileSync(authFile, JSON.stringify(disk0), "utf8")
    const goodFetch = async (url) => {
      const u = String(url)
      if (u.includes("/oauth/token")) return json({ access_token: makeJwt(uid, 1), refresh_token: "rt-new", expires_in: 3600 })
      if (u.includes("/relay/search")) return json(relayResources())
      return json({})
    }
    const renewed = await refreshAccount(acctAuth(uid, oldJwt), { fetchImpl: goodFetch, env: { ...process.env, CROLI_AUTH_FILE: authFile } })
    assert.equal(renewed.refresh, "rt-new")
    assert.equal(JSON.parse(readFileSync(authFile, "utf8")).refresh_token, "rt-new")
  } finally {
    if (prevFile === undefined) delete process.env.CROLI_AUTH_FILE; else process.env.CROLI_AUTH_FILE = prevFile
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.13：Clerk token 端点错误带 status/code（invalid_grant→401，网络→503）", async () => {
  const grantFetch = async () => json({ error: "invalid_grant", error_description: "Refresh token already used" }, 400)
  await assert.rejects(refreshOAuthToken("rt", { fetchImpl: grantFetch }), (e) => e.status === 401 && e.code === CODES.signInRequired && /already used/.test(e.message))
  const netFetch = async () => { throw new Error("ECONNRESET") }
  await assert.rejects(refreshOAuthToken("rt", { fetchImpl: netFetch }), (e) => e.status === 503 && e.code === CODES.upstreamUnavailable)
  const serverFetch = async () => json({ error: "server_error" }, 500)
  await assert.rejects(refreshOAuthToken("rt", { fetchImpl: serverFetch }), (e) => e.status === 500 && e.code === CODES.upstreamError)
})

// -- r12-account BUG3：ensureInvite 失败负缓存 --
test("0.1.13：ensureInvite 故障期 30s 负缓存（不再每次 usage 重打上游）", async () => {
  const uid = "r13-invite-fail"
  const auth = acctAuth(uid, makeJwt(uid))
  let hits = 0
  const failFetch = async (url) => {
    if (String(url).includes("/invite/")) { hits++; return json({ error: "upstream down" }, 503) }
    return json({})
  }
  await assert.rejects(ensureInvite(auth, { fetchImpl: failFetch }))
  assert.ok(hits >= 1 && hits <= 2, `故障首轮只应打 invite/code（及并行 invite/list），实际 ${hits}`)
  const hitsAfterFirst = hits
  const r2 = await ensureInvite(auth, { fetchImpl: failFetch })
  const r3 = await ensureInvite(auth, { fetchImpl: failFetch })
  assert.equal(r2, null)
  assert.equal(r3, null)
  assert.equal(hits, hitsAfterFirst, "负缓存期内仍重打上游")
  // 对照：成功路径 memo 不受影响（另一账号）
  const uid2 = "r13-invite-ok"
  const auth2 = acctAuth(uid2, makeJwt(uid2))
  let okHits = 0
  const okFetch = async (url) => {
    const u = String(url)
    if (u.includes("/invite/code")) { okHits++; return json({ code: "ABCD1234" }) }
    if (u.includes("/invite/list")) { okHits++; return json({ completedCount: 2 }) }
    return json({})
  }
  const a = await ensureInvite(auth2, { fetchImpl: okFetch })
  const b = await ensureInvite(auth2, { fetchImpl: okFetch })
  assert.equal(a.code, "ABCD1234")
  assert.equal(b.code, "ABCD1234")
  assert.equal(okHits, 2, "成功 TTL memo 失效")
})

test("0.1.13：会话类 401 不进邀请负缓存（续期后的重试不被自己刚记的失败吞掉）", async () => {
  const uid = "r13-invite-401"
  const oldJwt = makeJwt(uid)
  const newJwt = makeJwt(uid, 1)
  const authOld = acctAuth(uid, oldJwt)
  const authNew = { ...authOld, metadata: { ...authOld.metadata, croliAccessToken: newJwt } }
  const authzOf = (init) => String(init?.headers?.authorization ?? init?.headers?.Authorization ?? "")
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.includes("/invite/code")) {
      if (authzOf(init).includes(oldJwt)) return json({ code: 401, message: "登录已失效，请重新登录" })
      return json({ code: "WXYZ5678" })
    }
    if (u.includes("/invite/list")) return json({ completedCount: 1 })
    return json({})
  }
  await assert.rejects(ensureInvite(authOld, { fetchImpl }), (e) => e.status === 401)
  const out = await ensureInvite(authNew, { fetchImpl })
  assert.equal(out?.code, "WXYZ5678", "会话 401 误入负缓存，续期重试被吞")
})

// -- r12-stream 路回归 --
const CHAT_URL = `${BASE}/chat/completions`
const streamAuth = (uid) => ({ key: `csk_${uid}_abcdefghijklmnop`, uid, metadata: { userId: uid } })
const enc = new TextEncoder()
async function drain(response) {
  const reader = response.body.getReader()
  const dec = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += dec.decode(value, { stream: true })
  }
  return out
}

test("0.1.13：SSE data 行首 chunk 续期空闲预算（接近 idleMs 到达的健康流不误杀）", async () => {
  const auth = streamAuth("r13-sse-first")
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"HEAD"}}]}\n\n`))
      setTimeout(() => c.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"TA`)), 250)
      setTimeout(() => { c.enqueue(enc.encode(`IL"}}]}\n\n`)); c.enqueue(enc.encode("data: [DONE]\n\n")); c.close() }, 350)
    },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forwardRequest(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "DeepSeek-V4.1-Flash", stream: true }) }, auth, { fetchImpl, idleMs: 300, deviceIdentity: null })
  const text = await drain(res)
  assert.ok(!text.includes("stream_idle") && !text.includes("空闲超时"), `健康流被误杀：${text}`)
  assert.ok(text.includes("TAIL"), "首 chunk 滞后导致 TAIL 内容丢失")
})

test("0.1.13：非 SSE 200 body 超时 → 504 且真断上游（abort ctrl，pulls 停止）", async () => {
  const auth = streamAuth("r13-body-timeout")
  let pulls = 0
  let seenSignal = null
  // mock 按真实 fetch 语义把 body 绑到 init.signal：abort 即销毁源（undici 销 socket）。
  const fetchImpl = async (url, init) => {
    seenSignal = init.signal
    let timer
    const dribble = new ReadableStream({
      start(c) {
        const tick = () => { pulls++; try { c.enqueue(enc.encode(`data: {"partial":${pulls}}\n`)) } catch { return }; timer = setTimeout(tick, 40); timer.unref?.() }
        timer = setTimeout(tick, 0); timer.unref?.()
        init.signal.addEventListener("abort", () => { clearTimeout(timer); try { c.error(init.signal.reason) } catch {} }, { once: true })
      },
      cancel() { clearTimeout(timer) },
    })
    return new Response(dribble, { status: 200, headers: { "content-type": "application/json" } })
  }
  const res = await forwardRequest(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "DeepSeek-V4.1-Flash", stream: true }) }, auth, { fetchImpl, bodyTimeoutMs: 200, deviceIdentity: null })
  assert.equal(res.status, 504)
  assert.equal(seenSignal.aborted, true, "body 超时未 abort 真实 fetch signal（上游不断开）")
  const at = pulls
  await sleep(200)
  assert.ok(pulls <= at + 1, `返回后仍持续消费上游：${at} → ${pulls}`)
})

test("0.1.13：401 错误体归一后也断上游（discardUpstream）", async () => {
  const auth = streamAuth("r13-401-discard")
  let seenSignal = null
  const fetchImpl = async (url, init) => { seenSignal = init.signal; return json({ error: { message: "unauthenticated" } }, 401) }
  const res = await forwardRequest(CHAT_URL, { method: "POST", body: "{}" }, auth, { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 401)
  assert.equal(seenSignal.aborted, true, "401 归一后未断上游")
})

test("0.1.13：透传错误响应保留宿主 abort→上游链接（取消透传 body 时上游断开）", async () => {
  const auth = streamAuth("r13-passthrough-abort")
  let seenSignal = null
  const ac = new AbortController()
  const fetchImpl = async (url, init) => {
    seenSignal = init.signal
    let timer
    const dribble = new ReadableStream({
      start(c) {
        const tick = () => { try { c.enqueue(enc.encode("chunk:err-page-more\n")) } catch { return }; timer = setTimeout(tick, 30); timer.unref?.() }
        timer = setTimeout(tick, 0); timer.unref?.()
        init.signal.addEventListener("abort", () => { clearTimeout(timer); try { c.error(init.signal.reason) } catch {} }, { once: true })
      },
      cancel() { clearTimeout(timer) },
    })
    return new Response(dribble, { status: 500, headers: { "content-type": "text/plain" } })
  }
  const res = await forwardRequest(CHAT_URL, { method: "POST", body: "{}", signal: ac.signal }, auth, { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 500)
  assert.equal(seenSignal.aborted, false)
  ac.abort()
  await sleep(50)
  assert.equal(seenSignal.aborted, true, "透传 body 下载中宿主取消，上游不断开（finally 误移除监听）")
})

test("0.1.13：hop-by-hop 头不透传；本地头非法归 400（非 503）", async () => {
  const auth = streamAuth("r13-hop")
  let captured = null
  const fetchImpl = async (url, init) => { captured = init.headers; return json({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }) }
  await forwardRequest(CHAT_URL, {
    method: "POST", body: "{}",
    headers: { "transfer-encoding": "chunked", connection: "keep-alive", te: "trailers", trailer: "x", upgrade: "websocket", "keep-alive": "timeout=5", "proxy-authorization": "Basic x", "x-custom": "ok" },
  }, auth, { fetchImpl, deviceIdentity: null })
  const lower = Object.keys(captured).map((k) => k.toLowerCase())
  for (const h of ["transfer-encoding", "connection", "te", "trailer", "upgrade", "keep-alive", "proxy-authorization"]) {
    assert.ok(!lower.includes(h), `hop-by-hop 头透传：${h}`)
  }
  assert.ok(lower.includes("x-custom"), "正常自定义头被误过滤")
  // 本地头错误分类
  const rejectFetch = async () => { throw new TypeError("invalid transfer-encoding header") }
  const res = await forwardRequest(CHAT_URL, { method: "POST", body: "{}" }, auth, { fetchImpl: rejectFetch, deviceIdentity: null })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, CODES.invalidRequest)
})