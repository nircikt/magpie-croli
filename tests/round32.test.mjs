// tests/round32.test.mjs — 第三十二轮自检归（0.1.32）
// 覆盖：refresh-lock「较新优先」post-await 再合并的代数竞态——clear() 恰发生在
// `await running.promise` 期间时，再合并须按当前代数重判，否则两个较新代调用方
// 各自跑 fn → 一次性 refresh_token 双消耗（第二次必 invalid_grant）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRefreshLock } from "../src/refresh-lock.mjs"

test("0.1.32：clear 与较新优先 await 竞态——两个新代调用方单飞（fn 只跑一次）", async () => {
  let calls = 0
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveA
  const a = lock.run("k", () => new Promise((r) => { resolveA = r }), { minExpires: 100 })
  const b = lock.run("k", async () => { calls++; return { refresh: "B", expires: 150 } }, { minExpires: 200 })
  const c = lock.run("k", async () => { calls++; return { refresh: "C", expires: 150 } }, { minExpires: 200 })
  lock.clear("k") // await 期间作废在途 + bump 代数
  resolveA({ refresh: "OLD", expires: 150 }) // 旧结果不够新（150 < 200）
  const [ra, rb, rc] = await Promise.all([a, b, c])
  assert.equal(calls, 1, "较新代必须单飞，不得两个 fn 都跑")
  assert.equal(rb.refresh, rc.refresh, "B、C 应拿到同一次续期结果")
  assert.equal(ra.refresh, "OLD")
})

test("0.1.32：无 clear 的较新优先再合并仍单飞（不回归）", async () => {
  let calls = 0
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveA
  const a = lock.run("k", () => new Promise((r) => { resolveA = r }), { minExpires: 100 })
  const b = lock.run("k", async () => { calls++; return { refresh: "N", expires: 300 } }, { minExpires: 200 })
  const c = lock.run("k", async () => { calls++; return { refresh: "N2", expires: 300 } }, { minExpires: 200 })
  resolveA({ refresh: "OLD", expires: 150 })
  const [rb, rc] = await Promise.all([b, c])
  assert.equal(calls, 1)
  assert.equal(rb.refresh, rc.refresh)
})

test("0.1.32：await 后旧结果够新则复用、不跑自己的 fn（line 35 路径不受影响）", async () => {
  let calls = 0
  const lock = createRefreshLock({ replayMs: 60_000 })
  let resolveA
  const a = lock.run("k", () => new Promise((r) => { resolveA = r }), { minExpires: 100 })
  const b = lock.run("k", async () => { calls++; return { refresh: "B", expires: 500 } }, { minExpires: 200 })
  lock.clear("k")
  resolveA({ refresh: "OLD", expires: 500 }) // 500 >= 200 → 够新
  const rb = await b
  assert.equal(rb.refresh, "OLD", "旧在途结果够新应复用")
  assert.equal(calls, 0, "复用路径不跑自己的 fn")
})