// tests/round47.test.mjs — 第四十七轮：删除零引用冗余文件（0.1.47）
// 删两项（先取证再删，零覆盖损失）：
// ① assets/croli-mark.png（17856 B）——零代码引用；卡片图标早已是 package.json 里的 PNG data URI，
//    该文件只是原图存档。删后 icon 的单一来源就是 package.json 的 magpie.icon。
// ② registry-entry.json（428 B）——零代码引用；技能契约明确「registry-entry.json 非 magpie 官方契约，
//    只用于社区 registry 投稿」。实证：magpie.exe（114865664 B）中 "registry-entry" 出现 0 次，
//    magpie.com（1899037 B）同样 0 次，插件全仓 *.mjs 也 0 引用。
// 这些测试锁「不许再胖回去」+ 删文件不得伤及图标与入口契约。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import * as entry from "../index.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (f) => readFileSync(join(root, f), "utf8")

test("0.1.47：两个零引用冗余文件已删除", () => {
  assert.equal(existsSync(join(root, "assets/croli-mark.png")), false, "原图存档不得回到仓库")
  assert.equal(existsSync(join(root, "registry-entry.json")), false, "非契约文件不得回到仓库")
})

test("0.1.47：删原图后图标单一来源仍是 package.json 的合法 PNG data URI", () => {
  const pkg = JSON.parse(read("package.json"))
  const icon = String(pkg.magpie?.icon ?? "")
  assert.match(icon, /^data:image\/png;base64,/, "icon 必须是 PNG data URI（不依赖外部文件）")
  const raw = Buffer.from(icon.slice("data:image/png;base64,".length), "base64")
  assert.deepEqual([...raw.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG magic 必须完好")
  assert.ok(raw.length > 1000 && raw.length <= 1_048_576, `PNG 体积应在合理区间，实际 ${raw.length}`)
  assert.ok(icon.length > 20000, "图标不得被误删/截断")
})

test("0.1.47：全仓代码不得再引用被删的两个路径", () => {
  const files = ["index.mjs", ...readdirSync(join(root, "src")).filter((f) => f.endsWith(".mjs")).map((f) => "src/" + f), "scripts/check.mjs", ...readdirSync(join(root, "tests")).filter((f) => f.endsWith(".mjs") && f !== "round47.test.mjs").map((f) => "tests/" + f)]
  for (const f of files) {
    const code = read(f).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n")
    assert.equal(code.includes("croli-mark"), false, `${f} 不得引用已删原图`)
    assert.equal(code.includes("registry-entry"), false, `${f} 不得引用已删非契约文件`)
  }
})

test("0.1.47：删文件不得波及入口契约与显示名单一来源", () => {
  assert.deepEqual(Object.keys(entry).sort(), ["CroliPlusPlugin", "_internal"])
  const pkg = JSON.parse(read("package.json"))
  assert.equal(pkg.magpie.name, "croli", "显示名仍由 package.json magpie.name 决定")
  assert.equal(pkg.magpie.providers.croli.id, "croli", "provider id 绝不动")
  assert.equal(typeof pkg.magpie.summary, "string")
  assert.ok(pkg.magpie.summary.length > 0, "summary 仍在 package.json（不依赖 registry-entry）")
})