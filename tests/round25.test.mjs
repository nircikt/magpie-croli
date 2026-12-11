// tests/round25.test.mjs — 第二十五轮自检回归（0.1.25）
// 覆盖：上游基址单一来源（context.mjs）——croli.mjs CREDITS_BALANCE 与 croli-account.mjs
// CREDITS_BASE/CLERK_TOKEN_URL 不再内联字面量；域名迁移探针证实旧写法端点分裂（余额/OPS/ Clerk 仍打旧域名）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { CREDITS_BASE, CLERK_ISSUER } from "../src/context.mjs"
import { CREDITS_BALANCE } from "../src/croli.mjs"
import * as account from "../src/croli-account.mjs"

const srcDir = fileURLToPath(new URL("../src/", import.meta.url))

test("0.1.25：src 内除 context.mjs 外无内联上游 origin 字面量（防再漂移）", () => {
  const offenders = []
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith(".mjs") || f === "context.mjs") continue
    const text = readFileSync(srcDir + f, "utf8")
    if (/https:\/\/(?:ds|api|clerk|www)\.croli\.net/.test(text)) offenders.push(f)
  }
  assert.deepEqual(offenders, [])
})

test("0.1.25：CREDITS_BALANCE 由 context.CREDITS_BASE 派生", () => {
  assert.equal(CREDITS_BALANCE, `${CREDITS_BASE}/v1/account/balance`)
})

test("0.1.25：croli-account 的 CREDITS_BASE 即 context 单一来源，OPS/邀请端点随之派生", () => {
  assert.equal(account.CREDITS_BASE, CREDITS_BASE)
  assert.equal(account.OPS_HOME_URL, `${CREDITS_BASE}/v1/ops/home`)
  assert.equal(account.OPS_CHECKIN_URL, `${CREDITS_BASE}/v1/ops/checkin`)
  assert.equal(account.OPS_EVENTS_URL, `${CREDITS_BASE}/v1/ops/events`)
  assert.equal(account.INVITE_CODE_URL, `${CREDITS_BASE}/v1/invite/code`)
  assert.equal(account.INVITE_LIST_URL, `${CREDITS_BASE}/v1/invite/list?limit=1`)
})

test("0.1.25：CLERK_TOKEN_URL 与 oauth.mjs tokenRequest 同源（CLERK_ISSUER 派生）", () => {
  assert.equal(account.CLERK_TOKEN_URL, `${CLERK_ISSUER}/oauth/token`)
})