// 第十四轮自检（0.1.14）真实行为回归。TEMP fixtures only。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateKeyPairSync } from "node:crypto"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { CroliPlusPlugin } from "../index.mjs"
import { staticModels, liveModelEntry, BASE } from "../src/context.mjs"
import { fetchLiveModels, forwardRequest, vendorErrorOf } from "../src/croli.mjs"
import { ensureInvite, isAccountSessionRejected } from "../src/croli-account.mjs"
import { guardState, assertGuardAllowed, noteGuardFailure } from "../src/guard.mjs"
import { rewriteJsonBody, stripModelPrefix, ensureStreamUsage } from "../src/request-rewrite.mjs"
import { writeJson } from "../src/store.mjs"
import { errorText, errorResponse, CODES } from "../src/http.mjs"
import { deviceSignHeaders } from "../src/device-sign.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })
function makeJwt(sub, pad = 0) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "none" })}.${b64({ sub, ...(pad ? { pad: "x".repeat(pad) } : {}) })}.sig`
}
const uniq = () => Math.random().toString(36).slice(2)
const acctAuth = (uid, jwt, key) => ({
  key: key ?? `csk_${uid}_${uniq()}`,
  uid,
  refresh: "rt-old",
  expires: Date.now() - 1000,
  metadata: { userId: uid, kind: "croli-gateway-key", croliAccessToken: jwt, croliExpiresAt: new Date(Date.now() - 1000).toISOString() },
})
const keyAuth = (uid) => ({ key: `csk_${uid}_${uniq()}`, metadata: { kind: "croli-gateway-key", userId: uid } })
const mkPlugin = (opts = {}, env = {}) => CroliPlusPlugin({ magpie: { option: (_p, k) => opts[k], cardActions: true, ...env } }, {})
const FELL_BACK = Symbol.for("magpie.fellBack")
const chatUrl = `${BASE}/chat/completions`
const chatInit = { method: "POST", body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }], stream: false }), headers: {} }

// -- 契约：静态兜底必须标 fellBack --
test("0.1.14：provider.models 未登录兜底带 magpie.fellBack 标记", async () => {
  const plugin = await mkPlugin()
  const out = await plugin.provider.models({}, {})
  assert.ok(Object.keys(out).length > 0)
  assert.equal(out[FELL_BACK], true)
})

test("0.1.14：provider.models 上游失败 → fellBack + 30s 负缓存不重打；401 → expired 且负缓存", async () => {
  const uid = `r14-cat-${uniq()}`
  const auth = keyAuth(uid)
  let hits = 0
  const plugin = await CroliPlusPlugin({ magpie: { option: () => undefined } }, {
    fetch: async () => { hits++; return json({ error: "upstream down" }, 503) },
  })
  const out1 = await plugin.provider.models({}, { auth })
  assert.equal(out1[FELL_BACK], true)
  assert.equal(hits, 1)
  const out2 = await plugin.provider.models({}, { auth })
  assert.equal(out2[FELL_BACK], true)
  assert.equal(hits, 1, "负缓存期内重打上游")

  const uid2 = `r14-cat401-${uniq()}`
  const auth2 = keyAuth(uid2)
  let hits2 = 0
  const plugin2 = await CroliPlusPlugin({ magpie: { option: () => undefined } }, {
    fetch: async () => { hits2++; return json({ error: { message: "invalid api key" } }, 401) },
  })
  await assert.rejects(plugin2.provider.models({}, { auth: auth2 }), (e) => e.signIn === "expired")
  assert.equal(hits2, 1)
  const out3 = await plugin2.provider.models({}, { auth: auth2 })
  assert.equal(out3[FELL_BACK], true)
  assert.equal(hits2, 1, "401 后无负缓存，宿主每次展开列表重打上游")
})

// -- 功能：动态目录保留未知新模型 --
test("0.1.14：fetchLiveModels 保留未知新模型（保守条目），过滤 unusable 与空 id", async () => {
  const uid = `r14-live-${uniq()}`
  const auth = keyAuth(uid)
  const fetchImpl = async () => json({ data: [
    { id: "gpt-6-luna" },
    { id: "brand-new-model-x", display_name: "Brand New X" },
    { id: "grok-4.6" },
    { id: "" },
    null,
  ] })
  const rows = await fetchLiveModels(auth, { fetchImpl, deviceIdentity: null })
  const ids = rows.map((r) => r.id)
  assert.ok(ids.includes("brand-new-model-x"), "未知新模型被丢弃")
  assert.ok(!ids.includes("grok-4.6"))
  assert.ok(!ids.includes(""))
  const entry = rows.find((r) => r.id === "brand-new-model-x")
  assert.equal(entry.tool_call, true)
  assert.equal(entry.toolcall, true)
  assert.equal(entry.name, "Brand New X")
  assert.equal(entry.capabilities.output.text, true)
})

test("0.1.14：静态表顶层 reasoning/attachment 能力字段齐全", () => {
  for (const [id, m] of Object.entries(staticModels())) {
    assert.equal(m.reasoning, true, `${id} 缺顶层 reasoning`)
    assert.equal(typeof m.attachment, "boolean", `${id} 缺顶层 attachment`)
  }
  const known = liveModelEntry({ id: "gpt-6-luna" })
  assert.equal(known.id, "gpt-6-luna")
})

// -- 契约：refresh 瞬态保留旧令牌，终局才 expired --
test("0.1.14：auth.refresh 网络/5xx 瞬态 → undefined（保留旧令牌）；invalid_grant → signIn expired", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r14-refresh-"))
  const prevFile = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = join(dir, "auth.json")
  writeFileSync(process.env.CROLI_AUTH_FILE, JSON.stringify({ access_token: makeJwt("u"), refresh_token: "R1" }), "utf8")
  const orig = globalThis.fetch
  try {
    const uid = `r14-ref-${uniq()}`
    const auth = acctAuth(uid, makeJwt(uid))
    globalThis.fetch = async () => { throw new TypeError("fetch failed") }
    const plugin = await mkPlugin()
    assert.equal(await plugin.auth.refresh(auth), undefined, "瞬态网络错误把旧令牌打成 expired")
    globalThis.fetch = async () => json({ error: "server_error" }, 500)
    assert.equal(await plugin.auth.refresh({ ...auth, uid: `${uid}b`, metadata: { ...auth.metadata, userId: `${uid}b` } }), undefined)
    globalThis.fetch = async () => json({ error: "invalid_grant" }, 400)
    await assert.rejects(
      plugin.auth.refresh({ ...auth, uid: `${uid}c`, metadata: { ...auth.metadata, userId: `${uid}c` } }),
      (e) => e.signIn === "expired",
    )
    assert.equal(await plugin.auth.refresh({ key: auth.key }), undefined, "无 refresh 凭据应跳过")
  } finally {
    globalThis.fetch = orig
    if (prevFile === undefined) delete process.env.CROLI_AUTH_FILE; else process.env.CROLI_AUTH_FILE = prevFile
    rmSync(dir, { recursive: true, force: true })
  }
})

// -- 契约：J15 refreshLead = min(TTL/3, 40min) --
test("0.1.14：refreshLead ≤40min；loader 按凭据 TTL 动态给 lead", async () => {
  const plugin = await mkPlugin()
  assert.ok(plugin.auth.refreshLead <= 40 * 60_000)
  const uid = `r14-lead-${uniq()}`
  const auth = { ...keyAuth(uid), expires: Date.now() + 10 * 60_000 }
  const loader = await plugin.auth.loader(async () => auth)
  assert.ok(loader.refreshLead > 0 && loader.refreshLead <= 10 * 60_000 / 3 + 1000, `lead=${loader.refreshLead}`)
  const longAuth = { ...keyAuth(`${uid}L`), expires: Date.now() + 24 * 3600_000 }
  const loader2 = await plugin.auth.loader(async () => longAuth)
  assert.equal(loader2.refreshLead, 40 * 60_000)
})

// -- 契约：getAuth 抛错不得炸钩子 --
test("0.1.14：getAuth 抛错 → usage/checkin/action/loader 结构化兜底（不向上抛）", async () => {
  const plugin = await mkPlugin()
  const boom = async () => { throw new Error("auth store unreadable") }
  const usage = await plugin.auth.usage(boom)
  assert.equal(usage.signIn, "kept")
  assert.ok(Array.isArray(usage.windows))
  assert.match(usage.error, /auth store unreadable/)
  const checkin = await plugin.auth.checkin(boom)
  assert.equal(checkin.outcome, "failed")
  assert.equal(checkin.signIn, "kept")
  const action = await plugin.auth.action(boom, {}, { id: "checkin-now" })
  assert.equal(action.signIn, "kept")
  const loader = await plugin.auth.loader(boom)
  assert.ok(loader instanceof Response)
  assert.equal(loader.status, 401)
})

test("0.1.14：usage 无凭据/API Key 模式带 plan 与 signIn", async () => {
  const plugin = await mkPlugin()
  const none = await plugin.auth.usage(async () => null)
  assert.equal(none.plan, "croli")
  assert.equal(none.signIn, "kept")
  const apiOnly = await plugin.auth.usage(async () => keyAuth(`r14-apionly-${uniq()}`))
  assert.equal(apiOnly.plan, "croli")
  assert.equal(apiOnly.signIn, "kept")
})

// -- 功能：usage 缓存键含 Key 指纹（同 uid 换 Key 不回放旧额度） --
test("0.1.14：同 uid 换网关 Key → usage 缓存隔离（不回放旧 Key 的额度）", async () => {
  const uid = `r14-usagekey-${uniq()}`
  const jwt = makeJwt(uid)
  let balanceHits = 0
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/account/balance")) { balanceHits++; return json({ balance: balanceHits * 100 }) }
    return json({})
  }
  try {
    const plugin = await mkPlugin()
    const a1 = acctAuth(uid, jwt, `csk_${uid}_keyone_${uniq()}`)
    a1.expires = Date.now() + 3600_000
    a1.metadata.croliExpiresAt = new Date(Date.now() + 3600_000).toISOString()
    const a2 = { ...a1, key: `csk_${uid}_keytwo_${uniq()}` }
    const r1 = await plugin.auth.usage(async () => a1)
    const r2 = await plugin.auth.usage(async () => a2)
    assert.equal(balanceHits, 2, "换 Key 后回放了旧 Key 的额度缓存")
    assert.notEqual(r1.balance, r2.balance)
  } finally {
    globalThis.fetch = orig
  }
})

// -- 效率：credits 与 invite 并行 --
test("0.1.14：usage 的 invite 链与 credits 并行发起（不再串行等 credits）", async () => {
  const uid = `r14-par-${uniq()}`
  const jwt = makeJwt(uid)
  const events = []
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/account/balance")) { events.push("balance:start"); await sleep(80); events.push("balance:end"); return json({ balance: 5 }) }
    if (u.includes("/invite/code")) { events.push("invite:start"); await sleep(20); return json({ code: "ABCD1234" }) }
    if (u.includes("/invite/list")) return json({ completedCount: 1 })
    return json({})
  }
  try {
    const plugin = await mkPlugin({ invite: true })
    const auth = acctAuth(uid, jwt)
    auth.expires = Date.now() + 3600_000
    auth.metadata.croliExpiresAt = new Date(Date.now() + 3600_000).toISOString()
    const out = await plugin.auth.usage(async () => auth)
    assert.ok(out.windows.some((w) => String(w.name).startsWith("邀请链接")))
    assert.ok(events.indexOf("invite:start") < events.indexOf("balance:end"), `invite 仍串行等 credits：${events.join(",")}`)
  } finally {
    globalThis.fetch = orig
  }
})

test("0.1.14：ensureInvite 的 code/list 两个 GET 并行", async () => {
  const uid = `r14-invpar-${uniq()}`
  const auth = acctAuth(uid, makeJwt(uid))
  const events = []
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/invite/code")) { events.push("code:start"); await sleep(60); events.push("code:end"); return json({ code: "WXYZ9999" }) }
    if (u.includes("/invite/list")) { events.push("list:start"); return json({ completedCount: 3 }) }
    return json({})
  }
  const out = await ensureInvite(auth, { fetchImpl })
  assert.equal(out.code, "WXYZ9999")
  assert.ok(events.indexOf("list:start") < events.indexOf("code:end"), `list 仍串行等 code：${events.join(",")}`)
})

// -- 修复：读 GET 失败不再把写路径打入冷却 --
test("0.1.14：invite GET 5xx 不置写路径冷却（读/写退避解耦）", async () => {
  const uid = `r14-readguard-${uniq()}`
  const auth = acctAuth(uid, makeJwt(uid))
  const failFetch = async () => json({ error: "upstream down" }, 503)
  await assert.rejects(ensureInvite(auth, { fetchImpl: failFetch }))
  assert.equal(guardState(auth).cooldownUntil, 0, "只读 GET 失败把聊天写路径打入冷却")
  assert.doesNotThrow(() => assertGuardAllowed(auth, { kind: "write" }))
  // 对照：读路径 429 仍要退避（上游明确限流）
  const uid2 = `r14-readguard429-${uniq()}`
  const auth2 = acctAuth(uid2, makeJwt(uid2))
  await assert.rejects(ensureInvite(auth2, { fetchImpl: async () => json({ error: "rate limited" }, 429) }))
  assert.ok(guardState(auth2).cooldownUntil > Date.now(), "读路径 429 未退避")
})

// -- 错误分类：402 / 429 无头 / 200 额度信封 --
test("0.1.14：上游 402 → 429 + Retry-After + credit 文案", async () => {
  const auth = keyAuth(`r14-402-${uniq()}`)
  const fetchImpl = async () => json({ error: { message: "insufficient balance" } }, 402)
  const res = await forwardRequest(chatUrl, chatInit, auth, { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  const body = await res.json()
  assert.match(body.error.message, /余额|credit|balance/)
})

test("0.1.14：上游 429 无 Retry-After 头 → 出口恒带 retry-after", async () => {
  const auth = keyAuth(`r14-429-${uniq()}`)
  const fetchImpl = async () => json({ error: { message: "too many requests" } }, 429)
  const res = await forwardRequest(chatUrl, chatInit, auth, { fetchImpl, deviceIdentity: null })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
})

test("0.1.14：200 额度信封 → 429（不再 502 触发指数重试）；vendorErrorOf 分类", () => {
  const quota = vendorErrorOf({ error: { message: "quota exceeded" } })
  assert.equal(quota.status, 429)
  assert.equal(quota.retryAfter, 60)
  assert.equal(quota.message, "quota exceeded")
  const auth = vendorErrorOf({ code: 401, message: "登录已失效，请重新登录" })
  assert.equal(auth.status, 401)
  assert.equal(auth.signIn, "expired")
  assert.equal(isAccountSessionRejected(Object.assign(new Error("x"), { signIn: "expired" })), true)
  const other = vendorErrorOf({ error: { message: "no available channel" } })
  assert.equal(other.status, 502)
})

test("0.1.14：本地护栏 429 文案命中 creditWords 且带 retry-after", async () => {
  const auth = keyAuth(`r14-guardword-${uniq()}`)
  noteGuardFailure(auth, { status: 500 })
  const res = await forwardRequest(chatUrl, chatInit, auth, { fetchImpl: async () => json({}), deviceIdentity: null })
  assert.equal(res.status, 429)
  assert.ok(res.headers.get("retry-after"))
  const body = await res.json()
  assert.match(body.error.message, /credit|余额|balance/)
})

// -- 效率：rewrite 单 stringify / 原样返回；store 等值跳写 --
test("0.1.14：rewriteJsonBody 无变化时原样返回同一字符串（零序列化）", () => {
  const text = JSON.stringify({ model: "gpt-6-luna", stream: false, messages: [] })
  const out = rewriteJsonBody(text, [stripModelPrefix("croli/")])
  assert.equal(out, text)
  const big = JSON.stringify({ model: "croli/gpt-6-luna", stream: true, messages: [{ role: "user", content: "x".repeat(100_000) }] })
  const t0 = performance.now()
  const rewritten = rewriteJsonBody(big, [(body) => {
    if (body.model === "croli/gpt-6-luna") { body.model = "gpt-6-luna"; return true }
    return false
  }, ensureStreamUsage])
  const ms = performance.now() - t0
  const parsed = JSON.parse(rewritten)
  assert.equal(parsed.model, "gpt-6-luna")
  assert.equal(parsed.stream_options.include_usage, true)
  assert.ok(ms < 100, `100KB 重写耗时 ${ms.toFixed(1)}ms`)
})

test("0.1.14：writeJson 等值跳写（mtime 不变）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r14-store-"))
  try {
    const file = join(dir, "state.json")
    writeJson(file, { a: 1, b: [1, 2] })
    const m1 = statSync(file).mtimeMs
    await sleep(20)
    writeJson(file, { a: 1, b: [1, 2] })
    assert.equal(statSync(file).mtimeMs, m1, "等值重复写仍触盘")
    writeJson(file, { a: 2, b: [1, 2] })
    assert.ok(statSync(file).mtimeMs >= m1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.14：errorText 6MB HTML 先截断再正则（不阻塞事件循环）", () => {
  const html = `<html><body><h1>Bad Gateway</h1>${"<div>padding</div>".repeat(350_000)}</body></html>`
  const t0 = performance.now()
  const text = errorText({ _text: html })
  const ms = performance.now() - t0
  assert.match(text, /Bad Gateway/)
  assert.ok(ms < 30, `6MB HTML errorText 耗时 ${ms.toFixed(1)}ms`)
})

// -- 修复：设备签名不再泄漏 Node 原始 TypeError --
test("0.1.14：deviceSignHeaders 接受 Buffer/TypedArray/Stream body（不再泄漏 key.key TypeError）", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const identity = { deviceId: "dev-test", key: privateKey.export({ type: "pkcs8", format: "pem" }) }
  const args = { sk: "csk_test", method: "POST", url: chatUrl, identity }
  assert.ok(deviceSignHeaders({ ...args, body: "abc" })["x-croli-signature"])
  assert.ok(deviceSignHeaders({ ...args, body: Buffer.from("abc") })["x-croli-signature"])
  assert.ok(deviceSignHeaders({ ...args, body: new Uint8Array([1, 2, 3]) })["x-croli-signature"])
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close() } })
  assert.ok(deviceSignHeaders({ ...args, body: stream })["x-croli-signature"], "Stream body 抛 Node TypeError")
})

// -- 功能：SSE 总时长上限 --
test("0.1.14：SSE 持续 data 帧也有总时长上限（totalMs 到点断流补错误帧）", async () => {
  const auth = keyAuth(`r14-total-${uniq()}`)
  let cancelled = false
  const fetchImpl = async () => new Response(
    new ReadableStream({
      async pull(c) {
        await sleep(30)
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'))
      },
      cancel() { cancelled = true },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const res = await forwardRequest(chatUrl, { ...chatInit, body: JSON.stringify({ model: "gpt-6-luna", messages: [], stream: true }) }, auth, { fetchImpl, deviceIdentity: null, idleMs: 5000, totalMs: 200 })
  const t0 = Date.now()
  const text = await res.text()
  const ms = Date.now() - t0
  assert.ok(ms < 2000, `总时长上限未生效（${ms}ms）`)
  assert.match(text, /\[DONE\]/)
  assert.match(text, /空闲超时|stream_idle|断开/)
  await sleep(50)
  assert.ok(cancelled, "到点未 cancel 上游 reader")
})

// -- 契约：doCheckin 失败带 signIn --
test("0.1.14：doCheckin 会话终局失败 → outcome failed + signIn expired", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croli-r14-checkin-"))
  const prevFile = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = join(dir, "auth.json")
  const uid = `r14-ck-${uniq()}`
  const oldJwt = makeJwt(uid)
  writeFileSync(process.env.CROLI_AUTH_FILE, JSON.stringify({ access_token: oldJwt, refresh_token: "R1" }), "utf8")
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/oauth/token")) return json({ error: "invalid_grant" }, 400)
    if (u.includes("/ops/home")) return json({ code: 401, message: "登录已失效，请重新登录" })
    return json({})
  }
  try {
    const plugin = await mkPlugin({ autoCheckin: true, invite: true })
    const auth = acctAuth(uid, oldJwt)
    const out = await plugin.auth.checkin(async () => auth)
    assert.equal(out.outcome, "failed")
    assert.equal(out.signIn, "expired")
    const manual = await plugin.auth.action(async () => auth, {}, { id: "checkin-now" })
    assert.equal(manual.signIn, "expired")
  } finally {
    globalThis.fetch = orig
    if (prevFile === undefined) delete process.env.CROLI_AUTH_FILE; else process.env.CROLI_AUTH_FILE = prevFile
    rmSync(dir, { recursive: true, force: true })
  }
})

test("0.1.14：errorResponse 429 retry-after 归一（钳到 1..60）", () => {
  assert.equal(errorResponse("x", 429, CODES.rateLimited, { retryAfter: 300 }).headers.get("retry-after"), "60")
  assert.equal(errorResponse("x", 429, CODES.rateLimited, { retryAfter: 0 }).headers.get("retry-after"), "60")
  assert.equal(errorResponse("x", 429, CODES.rateLimited, { retryAfter: 7 }).headers.get("retry-after"), "7")
  assert.equal(errorResponse("x", 429, CODES.rateLimited).headers.get("retry-after"), "60")
})