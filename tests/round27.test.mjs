// tests/round27.test.mjs — 第二十七轮自检回归（0.1.27）
// 覆盖：官网主页 URL 单一来源（context.WEBSITE）——index.mjs 两处登录入口不再内联；
// round25 防漂移扫描补上 index.mjs（曾漏：域名迁移时登录入口分裂且测试不报）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { WEBSITE, INVITE_PAGE } from "../src/context.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const srcDir = fileURLToPath(new URL("../src/", import.meta.url))
const inlineOrigin = /https:\/\/(?:ds|api|clerk|www)\.croli\.net/

test("0.1.27：防漂移扫描覆盖 index.mjs + src（除 context.mjs 外无内联上游 origin）", () => {
  const offenders = []
  const idx = readFileSync(root + "index.mjs", "utf8")
  if (inlineOrigin.test(idx)) offenders.push("index.mjs")
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith(".mjs") || f === "context.mjs") continue
    if (inlineOrigin.test(readFileSync(srcDir + f, "utf8"))) offenders.push(f)
  }
  assert.deepEqual(offenders, [])
})

test("0.1.27：INVITE_PAGE 由 WEBSITE 派生（域名迁移单点改）", () => {
  assert.equal(WEBSITE, "https://www.croli.net/")
  assert.equal(INVITE_PAGE, `${WEBSITE}invite/`)
})

test("0.1.27：index.mjs 登录入口 URL 引用 WEBSITE 而非字面量", () => {
  const idx = readFileSync(root + "index.mjs", "utf8")
  assert.ok(idx.includes("WEBSITE } from \"./src/context.mjs\"") || idx.includes("WEBSITE,") && idx.includes("staticModels, WEBSITE"))
  assert.equal((idx.match(/url: WEBSITE,/g) || []).length, 2)
  assert.ok(!/url: "https:\/\/www\.croli\.net\/"/.test(idx))
})