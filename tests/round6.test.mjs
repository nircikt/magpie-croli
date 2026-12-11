// tests/round6.test.mjs —— 第六轮（0.1.7）回归：oauth error 分支 state 校验、quota 逐项有限校验、
// store tag 消毒、护栏累计排队预算与取消响应、readBody 挂死超时、流阶段 abort 真断上游、失败响应不钩首聊
import { test } from "node:test"
import assert from "node:assert/strict"

process.env.CROLI_DEVICE_KEY_DISABLE = "1"

import { startLoopback } from "../src/oauth.mjs"
import { QuotaShapeError, usageWindow } from "../src/quota.mjs"
import { cacheDir, fileOf } from "../src/store.mjs"
import { guardOf, takeChatSlot } from "../src/guard.mjs"
import { readBody } from "../src/http.mjs"
import { CroliPlusPlugin } from "../index.mjs"

const authOf = (id) => ({ access: `csk_test_key_${id}`, uid: id, metadata: { userId: id, croliAccessToken: "x.y.z" } })
const sleep = (ms) => new Promise((s) => setTimeout(s, ms))
const portOf = (lb) => Number(new URL(lb.redirectUri).port)

test("0.1.7：error 回调无 state / 错 state 不得中止登录，正确回调仍成功", async () => {
  const lb = await startLoopback({ state: "s6-ok", timeoutMs: 2000 })
  const port = portOf(lb)
  const r1 = await fetch(`http://127.0.0.1:${port}/callback?error=access_denied&error_description=attacker`)
  assert.equal(r1.status, 400)
  const r2 = await fetch(`http://127.0.0.1:${port}/callback?error=access_denied&state=wrong`)
  assert.equal(r2.status, 400)
  const r3 = await fetch(`http://127.0.0.1:${port}/callback?code=c6&state=s6-ok`)
  assert.equal(r3.status, 200)
  assert.deepEqual(await lb.wait(), { code: "c6", state: "s6-ok" })
  lb.close()
})

test("0.1.7：error 回调带正确 state 才 reject，error_description 截 200 字符", async () => {
  const lb = await startLoopback({ state: "s6-err", timeoutMs: 2000 })
  const port = portOf(lb)
  await fetch(`http://127.0.0.1:${port}/callback?error=access_denied&state=s6-err&error_description=${"x".repeat(300)}`)
  await assert.rejects(lb.wait(), (e) => e.message.length <= 200 && e.message.startsWith("xxx"))
  lb.close()
})

test("0.1.7：amount/limit/runsOut 逐项有限校验；amount 必须成对；used+limit 单项仍合法", () => {
  assert.throws(() => usageWindow({ name: "x", used: 1, limit: 10, amount: NaN }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "x", used: 1, amount: 5, limit: NaN }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "x", used: 1, amount: 5 }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "x", used: 1, limit: 10, runsOut: NaN }), QuotaShapeError)
  const w = usageWindow({ name: "x", used: 1, limit: 10 })
  assert.equal(w.limit, 10)
  assert.equal(w.amount, undefined)
})

test("0.1.7：fileOf 消毒 tag/prefix，../ 逃不出 cache 目录", () => {
  const p = fileOf("croli-plus-guard", "../../evil")
  assert.ok(p.startsWith(cacheDir()), p)
  assert.ok(!p.includes(".."), p)
})

test("0.1.7：排队预算累计 ≤5s——睡醒后竞争加剧超预算直接 429", async () => {
  const auth = authOf("r6-queue-budget")
  const t0 = Date.now()
  guardOf(auth).lastAt = t0 + 1500 // 首轮 wait 3500（minInterval 2000）
  setTimeout(() => { guardOf(auth).lastAt = Date.now() + 3150 }, 50) // 醒时 wait 1700 → 累计 5200 > 5000
  const started = Date.now()
  await assert.rejects(takeChatSlot(auth, { minIntervalMs: 2000 }), (e) => e.status === 429)
  assert.ok(Date.now() - started < 4500, "应在累计超预算时立即 429，不睡满")
})

test("0.1.7：readBody 头到 body 挂死有超时兜底，归一 {}", async () => {
  const hung = new Response(new ReadableStream({ pull() {} }), { status: 200 })
  const started = Date.now()
  assert.deepEqual(await readBody(hung, { timeoutMs: 60 }), {})
  assert.ok(Date.now() - started < 1000)
})

test("0.1.7：排队 sleep 期间宿主取消 → 立即 499 且不扣日预算/滑窗", async () => {
  const auth = authOf("r6-sleep-abort")
  guardOf(auth).lastAt = Date.now() + 800
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 50)
  const started = Date.now()
  await assert.rejects(takeChatSlot(auth, { signal: ac.signal }), (e) => e.status === 499)
  assert.ok(Date.now() - started < 400, "取消应立即响应，不睡满 800ms")
  const g = guardOf(auth)
  assert.ok(!g.dayCount, `被取消请求扣了日预算：${g.dayCount}`)
  assert.equal((g.window ?? []).length, 0)
})

test("0.1.7：失败响应（502）不触发首聊上报链", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const auth = authOf("r6-fail-nohook")
  const loader = await plugin.auth.loader(async () => auth)
  let calls = 0
  const orig = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    return new Response('{"error":{"message":"boom"}}', { status: 502, headers: { "content-type": "application/json" } })
  }
  try {
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    assert.equal(res.status, 502)
    await sleep(150)
    assert.equal(calls, 1, `失败响应触发了上报链：calls=${calls}`)
  } finally {
    globalThis.fetch = orig
  }
})

test("0.1.7：流阶段宿主 abort 真断上游，且取消不上报首聊", async () => {
  const plugin = await CroliPlusPlugin({ magpie: { option: (p, k) => (k === "autoCheckin" ? true : undefined) } }, {})
  const auth = authOf("r6-stream-abort")
  const loader = await plugin.auth.loader(async () => auth)
  let calls = 0
  let upstreamCancelled = false
  const frame = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
  const orig = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    return new Response(new ReadableStream({
      pull(c) { c.enqueue(frame) },
      cancel() { upstreamCancelled = true },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const ac = new AbortController()
    const res = await loader.fetch("https://ds.croli.net/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }), signal: ac.signal })
    const reader = res.body.getReader()
    await reader.read()
    ac.abort()
    const end = await reader.read()
    assert.equal(end.done, true, "abort 后包装流应安静结束")
    await sleep(100)
    assert.equal(upstreamCancelled, true, "abort 后上游未被真断")
    assert.equal(calls, 1, `取消触发了上报链：calls=${calls}`)
  } finally {
    globalThis.fetch = orig
  }
})