// tests/round33.test.mjs — 第三十三轮自检回归（0.1.33）
// 覆盖：导出纯函数/构造器对任意（含 null/数字/数组/坏形状）输入的「契约完备性」——
// 只许返回声明形状或抛本模块有形状错误（QuotaShapeError），不得抛裸 TypeError/RangeError。
// 本轮由此矩阵命中 quota.usage(null) 抛 TypeError（参数默认值不兜 null），已修复。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import * as http from "../src/http.mjs"
import * as name from "../src/account-name.mjs"
import * as cred from "../src/credential.mjs"
import * as checkin from "../src/checkin.mjs"
import * as rw from "../src/request-rewrite.mjs"
import * as invite from "../src/invite.mjs"
import * as quota from "../src/quota.mjs"
import * as croli from "../src/croli.mjs"

const HOSTILE = [null, 0, -1, 1, NaN, Infinity, -Infinity, "", "x", "  ", "{}", "[1,2]", '{"a":1}',
  true, false, [], [1], {}, { a: 1 }, { error: {} }, { error: { code: "x" } }, { _text: "<b>hi</b>" },
  { error: null }, { message: 42 }, { code: 0 }, { balance: null }, { points: "7" },
  "x".repeat(5000), { nested: { deep: { deeper: [1, { x: null }] } } }]

const CASES = [
  ["errorText", (v) => http.errorText(v)],
  ["isBanned", (v) => http.isBanned(403, v)],
  ["isLoginBroken", (v) => http.isLoginBroken(401, v)],
  ["maskPhone", (v) => name.maskPhone(v)],
  ["looksLikeIdentifier", (v) => name.looksLikeIdentifier(v)],
  ["accountLabelOf", (v) => name.accountLabelOf(v)],
  ["rawCredentialOf", (v) => cred.rawCredentialOf(v)],
  ["credentialKindOf", (v) => cred.credentialKindOf(v)],
  ["uidOf", (v) => cred.uidOf(v)],
  ["accountJwtOf", (v) => cred.accountJwtOf(v)],
  ["billKey", (v) => checkin.billKey(v)],
  ["isPositiveGrant", (v) => checkin.isPositiveGrant(v)],
  ["reconcileCheckin", (v) => checkin.reconcileCheckin({ before: v, after: v })],
  ["rewriteJsonBody", (v) => rw.rewriteJsonBody(v, [rw.stripModelPrefix("croli"), rw.ensureStreamUsage()])],
  ["parseCroliInviteInput", (v) => invite.parseCroliInviteInput(v)],
  ["inviteFallbackOf", (v) => invite.inviteFallbackOf(v, v, v)],
  ["usage", (v) => quota.usage(v)],
  ["vendorErrorOf", (v) => croli.vendorErrorOf(v)],
  ["jwtPayload", (v) => croli.jwtPayload(v)],
]

test("0.1.33：导出纯函数对任意输入不抛非契约错误", () => {
  const bad = []
  for (const [label, fn] of CASES) {
    for (const v of HOSTILE) {
      try {
        fn(v)
      } catch (e) {
        bad.push(`${label}(${JSON.stringify(v)?.slice(0, 30)}) 抛 ${e?.name}: ${String(e?.message).slice(0, 60)}`)
      }
    }
  }
  assert.deepEqual(bad, [], `非契约抛出：\n${bad.join("\n")}`)
})

test("0.1.33：usageWindow 只抛 QuotaShapeError（极端时间串也不得 RangeError）", () => {
  for (const v of HOSTILE) {
    try {
      quota.usageWindow(v)
    } catch (e) {
      assert.ok(e instanceof quota.QuotaShapeError, `usageWindow(${JSON.stringify(v)?.slice(0, 30)}) 抛了 ${e?.name}`)
    }
  }
  for (const d of ["275760-09-13T00:00:00Z", "275760-09-13T00:00:01Z", "9999-12-31T23:59:59Z",
    "+275760-09-13T00:00:00Z", "1e300", "9".repeat(20), "2026-13-45T99:99:99Z", "-271821-04-20T00:00:00Z"]) {
    try {
      quota.usageWindow({ name: "w", used: 1, resetsAt: d })
    } catch (e) {
      assert.ok(e instanceof quota.QuotaShapeError, `resetsAt=${d} 抛了 ${e?.name}`)
    }
  }
})

test("0.1.33：usage(null) 与 usage() 等价（null 归一空对象，不抛 TypeError）", () => {
  assert.deepEqual(quota.usage(null), quota.usage())
  const out = quota.usage(null)
  assert.equal(out.plan, "croli")
  assert.deepEqual(out.windows, [])
  assert.equal(out.error, "额度暂不可用")
})

test("0.1.33：usage 正常入参行为不变（不回归）", () => {
  const w = quota.usageWindow({ name: "余额", balance: 10, unit: "积分" })
  const ok = quota.usage({ plan: "croli", windows: [w] })
  assert.equal(ok.plan, "croli")
  assert.equal(ok.windows.length, 1)
  assert.equal(ok.error, undefined)
  const withErr = quota.usage({ plan: "croli", windows: [w], error: "未登录" })
  assert.equal(withErr.windows.length, 2)
  assert.equal(withErr.windows[1].textOnly, true)
  const noWin = quota.usage({ plan: "croli", windows: [], error: "未登录" })
  assert.deepEqual(noWin.windows, [])
  assert.equal(noWin.error, "未登录")
})