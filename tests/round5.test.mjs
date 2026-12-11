// tests/round5.test.mjs —— 第五轮自检修复回归：oauth 放弃/预取消、坏 resetsAt、护栏并发、
// null body、已消费 Request、refresh-lock 过期回放与清扫、账号显示名容错
import { test } from "node:test"
import assert from "node:assert/strict"

import { startLoopback } from "../src/oauth.mjs"
import { usageWindow } from "../src/quota.mjs"
import { guardOf, releaseChatSlot, takeChatSlot } from "../src/guard.mjs"
import { readBody } from "../src/http.mjs"
import { fetchCredits, forwardRequest } from "../src/croli.mjs"
import { createRefreshLock } from "../src/refresh-lock.mjs"
import { accountLabelOf, maskPhone, resolveAccountLabel } from "../src/account-name.mjs"

const authOf = (id) => ({ access: `csk_test_key_${id}`, metadata: { kind: "croli-gateway-key", userId: id } })

test("D1：登录被放弃（不调 wait）超时 reject 不变成 unhandledRejection", async () => {
  const lb = await startLoopback({ state: "s-round5", timeoutMs: 40 })
  await new Promise((s) => setTimeout(s, 120)) // 放弃窗口：无人持 wait()
  await assert.rejects(lb.wait(), /登录超时/) // 真实调用者仍拿到错误
  lb.close()
})

test("D3：预取消 signal 直接 throw，不起 listen 不留句柄", async () => {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(startLoopback({ state: "s-pre", signal: ac.signal }), /登录已取消/)
})

test("B1/B5：坏 resetsAt（巨数/NaN/0）降级缺省，不抛 RangeError 杀整卡", () => {
  for (const bad of [1e30, NaN, Infinity, 0, -5]) {
    const w = usageWindow({ name: "t", used: 1, limit: 2, resetsAt: bad })
    assert.equal(w.resetsAt, undefined, `resetsAt=${bad}`)
  }
  const ok = usageWindow({ name: "t", used: 1, limit: 2, resetsAt: 1_760_000_000 })
  assert.match(ok.resetsAt, /^2025-/)
})

test("C1：并发 takeChatSlot 最小间隔不失守（窗口/日预算不超上限）", async () => {
  const auth = authOf("r5-concurrent")
  await Promise.all([takeChatSlot(auth), takeChatSlot(auth)])
  const g = guardOf(auth)
  assert.equal(g.window.length, 2)
  assert.equal(g.dayCount, 2)
  assert.ok(g.window[1] - g.window[0] >= 900, `间隔 ${g.window[1] - g.window[0]}ms 应 ≥900ms`)
  releaseChatSlot(auth)
  releaseChatSlot(auth)
})

test("C1：滑窗 19/20 时并发两请求只放行一个，另一个 429", async () => {
  const auth = authOf("r5-window-race")
  const g = guardOf(auth)
  const now = Date.now()
  g.window = Array.from({ length: 19 }, (_, i) => now - i * 100)
  const results = await Promise.allSettled([takeChatSlot(auth), takeChatSlot(auth)])
  const okCount = results.filter((r) => r.status === "fulfilled").length
  const bad = results.find((r) => r.status === "rejected")
  assert.equal(okCount, 1)
  assert.equal(bad.reason.status, 429)
  releaseChatSlot(auth)
})

test("B2：上游 200 body=null/非对象 归一 {_text}，fetchCredits 抛有形状 502", async () => {
  assert.deepEqual(await readBody(new Response("null")), { _text: "null" })
  assert.deepEqual(await readBody(new Response("42")), { _text: "42" })
  await assert.rejects(
    fetchCredits({ access: "csk_test_key_r5-null", metadata: { userId: "r5-null", croliAccessToken: "x.y.z" } }, { fetchImpl: async () => new Response("null", { status: 200 }) }),
    (e) => e.status === 502 && typeof e.code === "string",
  )
})

test("H1：已消费的 Request body → 可读 400，不是裸 reject", async () => {
  const req = new Request("https://ds.croli.net/v1/chat/completions", { method: "POST", body: "{}" })
  await req.text() // 消费掉
  const res = await forwardRequest(req, undefined, authOf("r5-consumed"), { fetchImpl: async () => new Response("{}", { status: 200 }), deviceIdentity: null })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.match(body.error.message, /请求体无法读取/)
})

test("C2：refresh-lock 回放校验过期——过期凭据不再回放 60s", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let n = 0
  const fn = async () => { n++; return { expires: Date.now() - 1000 } }
  await lock.run("k", fn)
  await lock.run("k", fn)
  assert.equal(n, 2)
  let m = 0
  const fn2 = async () => { m++; return { expires: Date.now() + 60_000 } }
  await lock.run("k2", fn2)
  await lock.run("k2", fn2)
  assert.equal(m, 1)
})

test("A1：replayMs=0 不存回放条目（checkinLock 不积垃圾）", async () => {
  const lock = createRefreshLock({ replayMs: 0 })
  let n = 0
  const fn = async () => { n++; return { ok: true } }
  await lock.run("k", fn)
  await lock.run("k", fn)
  assert.equal(n, 2)
})

test("G1-G3：显示名挡 null/对象 name，手机号剥 86 国家码", () => {
  assert.equal(resolveAccountLabel(null), "")
  assert.equal(accountLabelOf({ name: { a: 1 } }), "")
  assert.equal(maskPhone("+86 138 1234 1234"), "138****1234")
  assert.equal(maskPhone("13812341234"), "138****1234")
})