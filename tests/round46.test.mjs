// tests/round46.test.mjs — 第四十六轮：臃肿收口（0.1.46）
// 本轮不是修 bug，是收臃肿，四项：
// ① `function fail` 曾在 croli.mjs / croli-account.mjs / guard.mjs 各私藏一份（三份重复）→ 收敛到 http.mjs 单一来源
// ② status.mjs 的 isDeviceError + DEVICE_PATTERNS 全仓零引用（死代码）→ 删除
// ③ 8 个「仅内部自用却 export」的符号收窄公共面（generatePkce/randomState/decodeJwt/buildOAuthUrl/
//    jsonResponse/findTask/CREDENTIAL_TARGET/defaultCroliAuthFiles）
// ④ check.mjs 硬编码 40 个 round 名清单 → 动态发现 tests/*.test.mjs 全量（此前漏掉 14 个非 round 命名文件）
// 这些测试锁的是「不许再胖回去」的结构不变量，以及收敛后行为等价。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { fail } from "../src/http.mjs"
import * as http from "../src/http.mjs"
import * as oauth from "../src/oauth.mjs"
import * as status from "../src/status.mjs"
import * as account from "../src/croli-account.mjs"
import * as deviceSign from "../src/device-sign.mjs"
import * as desktopImport from "../src/desktop-import.mjs"
import * as entry from "../index.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const srcFiles = ["index.mjs", ...readdirSync(join(root, "src")).filter((f) => f.endsWith(".mjs")).map((f) => "src/" + f)]
const read = (f) => readFileSync(join(root, f), "utf8")

test("0.1.46：fail 只在 http.mjs 定义，三个消费模块都从单一来源导入", () => {
  const definers = srcFiles.filter((f) => /(?:^|\n)(?:export )?function fail\b/.test(read(f)))
  assert.deepEqual(definers, ["src/http.mjs"], "不得再有第二份 fail 定义")
  for (const f of ["src/croli.mjs", "src/croli-account.mjs", "src/guard.mjs"]) {
    assert.match(read(f), /import\s*\{[^}]*\bfail\b[^}]*\}\s*from\s*"\.\/http\.mjs"/, `${f} 必须导入 fail`)
  }
})

test("0.1.46：收敛后的 fail 与原三参/四参写法行为等价", () => {
  const three = fail("炸了", 429, "rate_limited")
  assert.ok(three instanceof Error)
  assert.equal(three.message, "炸了")
  assert.equal(three.status, 429)
  assert.equal(three.code, "rate_limited")
  assert.deepEqual(Object.keys(three).sort(), ["code", "status"], "三参调用不得多出属性")
  const four = fail("续期失败", 502, "upstream_error", { rotatedRefresh: "rt2" })
  assert.equal(four.rotatedRefresh, "rt2", "account 版 extra 形参必须仍生效")
  assert.equal(four.status, 502)
  assert.equal(fail(null, 400, "invalid_request").message, "null", "String(message) 归一不变")
})

test("0.1.46：死代码 isDeviceError 已删且全仓无代码引用", () => {
  assert.equal("isDeviceError" in status, false)
  assert.equal(typeof status.isModelUnserved, "function", "同模块活代码不得被误删")
  // 只扫代码行：注释里说明「删掉了 isDeviceError」是该留的文档，不算引用。
  const codeOf = (f) => read(f).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n")
  for (const f of [...srcFiles, ...readdirSync(join(root, "tests")).filter((x) => x.endsWith(".mjs") && x !== "round46.test.mjs").map((x) => "tests/" + x)]) {
    assert.equal(codeOf(f).includes("isDeviceError"), false, `${f} 不得再引用 isDeviceError`)
    assert.equal(codeOf(f).includes("DEVICE_PATTERNS"), false, `${f} 不得再引用 DEVICE_PATTERNS`)
  }
})

test("0.1.46：8 个仅内部自用的符号不再出现在模块公共导出面", () => {
  for (const name of ["generatePkce", "randomState", "decodeJwt", "buildOAuthUrl"]) assert.equal(name in oauth, false, `oauth 不得再导出 ${name}`)
  assert.equal("jsonResponse" in http, false)
  assert.equal("findTask" in account, false)
  assert.equal("CREDENTIAL_TARGET" in deviceSign, false)
  assert.equal("defaultCroliAuthFiles" in desktopImport, false)
  // 活导出不得被误伤
  assert.equal(typeof http.fail, "function")
  assert.equal(typeof http.errorResponse, "function")
  assert.equal(typeof oauth.beginOAuth, "function")
  assert.equal(typeof account.recordDailyConversation, "function")
  assert.equal(typeof deviceSign.loadDeviceIdentity, "function")
})

test("0.1.46：入口导出面仍只有 CroliPlusPlugin 与 _internal（收窄不得波及入口）", () => {
  assert.deepEqual(Object.keys(entry).sort(), ["CroliPlusPlugin", "_internal"])
})

test("0.1.46：check.mjs 动态发现全部测试文件，不再有硬编码 round 清单与门禁盲区", () => {
  const check = read("scripts/check.mjs")
  assert.equal(/const testFiles = \["round6"/.test(check), false, "不得回退到硬编码清单")
  assert.match(check, /readdirSync\(join\(root, "tests"\)\)/, "必须动态发现 tests 目录")
  const onDisk = readdirSync(join(root, "tests")).filter((f) => f.endsWith(".test.mjs"))
  // 门禁必须覆盖磁盘上每一个测试文件（此前 40/54，漏 14 个）
  assert.ok(onDisk.length >= 54, `测试文件数应 ≥54，实际 ${onDisk.length}`)
  for (const f of ["behavior.test.mjs", "checkin.test.mjs", "compliance.test.mjs", "device-sign.test.mjs", "forward.test.mjs", "guard-persist.test.mjs", "guard.test.mjs", "invite.test.mjs", "mount.test.mjs", "quota.test.mjs", "round5.test.mjs", "stream-fold.test.mjs", "stream-watchdog.test.mjs", "usage-cache-fail.test.mjs"]) {
    assert.ok(onDisk.includes(f), `曾漏掉的 ${f} 必须在磁盘上并被动态发现覆盖`)
  }
})