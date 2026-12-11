// tests/round38.test.mjs — 第三十八轮自检回归（0.1.38）
// 覆盖：guard 持久化存档的裸 Number() 定型——损坏存档 dayCount:[500] 被强转成 500，
// 让当日所有模型调用本地 429；backoffMs:true → 1ms，15s 退避形同虚设。
// 现统一走 numeric.isNumericLike，与 0.1.35 的金额/计数口径同源。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileOf, writeJson } from "../src/store.mjs"
import { fingerprint } from "../src/credential.mjs"
import { guardOf, accountKeyOf, localDayKey, takeChatSlot } from "../src/guard.mjs"

let seq = 0
function seed(bad) {
  const uid = `r38-${process.pid}-${seq++}-${Date.now()}`
  const auth = { key: "csk_probe", metadata: { userId: uid } }
  writeJson(fileOf("croli-plus-guard", fingerprint(accountKeyOf(auth))), {
    banned: false, dayKey: localDayKey(), dayCount: bad, backoffMs: bad,
    cooldownUntil: 0, lastSeenAt: 0, chatDay: "", chatDone: false,
  })
  return { auth, g: guardOf(auth) }
}

test("0.1.38：布尔/数组/对象存档 dayCount 归 0，不再把当日调用锁成 429", async () => {
  for (const bad of [true, [500], [1], {}, null, "abc", ""]) {
    const { auth, g } = seed(bad)
    assert.equal(g.dayCount, 0, `存档 ${JSON.stringify(bad)} 的 dayCount 应归 0`)
    assert.equal(g.backoffMs, 0, `存档 ${JSON.stringify(bad)} 的 backoffMs 应归 0`)
    await assert.doesNotReject(takeChatSlot(auth), `存档 ${JSON.stringify(bad)} 不应让 takeChatSlot 429`)
  }
})

test("0.1.38：合法数字与数字字符串存档不回归（\"500\" 仍锁当日预算）", () => {
  assert.equal(seed(500).g.dayCount, 500)
  assert.equal(seed("500").g.dayCount, 500)
  assert.equal(seed("15").g.backoffMs, 15)
  assert.equal(seed(0).g.dayCount, 0)
  assert.equal(seed(-3).g.dayCount, 0, "负数仍归 0")
})