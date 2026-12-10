// tests/usage-cache-fail.test.mjs —— 失败态额度缓存不得把 Error 当成功值返回
import { test } from "node:test"
import assert from "node:assert/strict"
import { createUsageCache } from "../src/usage-cache.mjs"

test("失败 5s 内重复读一律抛错，且不打上游（不返回 Error 对象当额度）", async () => {
  const cache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })
  let calls = 0
  const loader = async () => {
    calls++
    throw new Error("上游 403")
  }
  await assert.rejects(() => cache.read("u", loader), /上游 403/)
  const second = cache.read("u", loader)
  await assert.rejects(() => second, (e) => e instanceof Error && e.message === "上游 403")
  await assert.rejects(() => cache.read("u", loader), /上游 403/)
  assert.equal(calls, 1, `失败冷却期内打了 ${calls} 次上游`)
})

test("过期但有旧值时失败走 SWR：返回旧值不丢额度、不显示 undefined", async () => {
  let t = 0
  const cache = createUsageCache({ ttlMs: 1, failTtlMs: 5_000, now: () => t++ })
  assert.equal((await cache.read("u", async () => ({ balance: 100 }))).balance, 100)
  // TTL 已过、旧值仍在：新 loader 失败时应回退到旧值，而不是把 Error 当余额返回
  const stale = await cache.read("u", async () => {
    throw new Error("boom")
  })
  assert.equal(stale.balance, 100)
})

test("F5: 连续失败超过 failTtl 仍保留最后成功值（不丢旧余额）", async () => {
  let t = 0
  const cache = createUsageCache({ ttlMs: 1, failTtlMs: 5, now: () => t })
  await cache.read("u", async () => ({ balance: 100 }))
  t += 2 // TTL 过期
  const stale1 = await cache.read("u", async () => { throw new Error("e1") })
  assert.equal(stale1.balance, 100)
  t += 10 // failTtl 也过期：旧版这里会把 Error 当值返回/抛错丢掉 lastGood
  const stale2 = await cache.read("u", async () => { throw new Error("e2") })
  assert.equal(stale2.balance, 100, "failTtl 后仍应回退到最后成功值")
})

test("F4: 等待超时不清 pending，后台 load 仍单飞（第二个调用者不重打上游）", async () => {
  const cache = createUsageCache({ ttlMs: 60_000 })
  let calls = 0
  let resolveLoad
  const loader = () => {
    calls++
    return new Promise((r) => { resolveLoad = r })
  }
  // 第一个调用者用极短超时先放弃，但后台 load 仍在跑
  await assert.rejects(() => cache.read("u", loader, { timeoutMs: 5 }), /等待超时/)
  // 第二个调用者应等同一个 pending，而不是发起新 load
  const second = cache.read("u", loader, { timeoutMs: 500 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls, 1, `超时后单飞被打破，打了 ${calls} 次上游`)
  resolveLoad({ balance: 42 })
  assert.equal((await second).balance, 42)
})

test("并发读同一 key 只发一次上游，两个调用者拿到同一结果", async () => {
  const cache = createUsageCache()
  let calls = 0
  const loader = async () => {
    calls++
    await new Promise((r) => setTimeout(r, 20))
    return { balance: 7 }
  }
  const [a, b] = await Promise.all([cache.read("u", loader), cache.read("u", loader)])
  assert.equal(a.balance, 7)
  assert.equal(b.balance, 7)
  assert.equal(calls, 1)
})