// scripts/check.mjs —— 交付前自检（skill §8 B2）
// 动态 import 真实源码做断言 + manifest/图标合法性 + 全源码无本机路径/真凭据。
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const fails = []
const ok = (cond, label) => {
  if (cond) console.log(`  ok  ${label}`)
  else {
    fails.push(label)
    console.log(`FAIL  ${label}`)
  }
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
console.log("manifest")
ok(pkg.type === "module", "type: module")
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main === exports === ./index.mjs")
ok(typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version), "version 语义化")
ok(typeof pkg.magpie?.summary === "string" && pkg.magpie.summary.length > 0, "magpie.summary 存在")
ok(/^>=20$/.test(String(pkg.engines?.node)), "engines.node >=20")
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, "magpie.name 存在")
ok(typeof pkg.magpie?.providers?.croli?.id === "string", "magpie.providers.croli 声明")
ok(Number.isInteger(pkg.magpie?.maxConcurrency) && pkg.magpie.maxConcurrency >= 1, "maxConcurrency 为正整数")

const icon = String(pkg.magpie?.icon ?? "")
// 0.1.4 起 icon 用官网 alligator-mark.png 的 PNG data URI；兼容旧的内联 SVG。
if (icon.startsWith("data:image/png;base64,")) {
  const buf = Buffer.from(icon.slice("data:image/png;base64,".length), "base64")
  ok(buf.length > 0 && buf.length <= 1_048_576, "icon PNG ≤1MB")
  ok(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "icon 是合法 PNG magic")
} else {
  ok(icon.startsWith("data:image/svg+xml"), "icon 是内联 SVG 或官网 PNG")
  const svg = decodeURIComponent(icon.replace(/^data:image\/svg\+xml,?/, ""))
  ok(svg.trim().startsWith("<svg") && svg.includes("</svg>"), "icon 是合法闭合 SVG")
  ok(!/<script/i.test(svg), "icon 无脚本")
}

console.log("entry")
const entry = await import(pathToFileURL(join(root, "index.mjs")).href)
ok(
  JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(["CroliPlusPlugin", "_internal"]),
  "入口只导出 CroliPlusPlugin 与 _internal",
)
const plugin = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
ok(typeof plugin.config === "function", "config 钩子")
ok(plugin.auth?.provider === "croli", "auth.provider = croli（id 不可变）")
ok(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length >= 3, "登录方式 >= 3")
for (const k of ["refresh", "loader", "usage", "checkin"]) ok(typeof plugin.auth[k] === "function", `auth.${k}`)
ok(
  typeof plugin.auth.refreshLead === "number" && plugin.auth.refreshLead <= 40 * 60_000,
  "refreshLead ≤40min（J15）",
)

const cfg = {}
await plugin.config(cfg)
ok(Object.keys(cfg.provider?.croli?.models ?? {}).length > 0, "未登录也给静态模型")

console.log("contract")
const { staticModels, liveModelEntry } = await import(pathToFileURL(join(root, "src/context.mjs")).href)
const models = staticModels()
ok(Object.keys(models).length > 0, "静态表非空")
for (const [id, m] of Object.entries(models)) {
  ok(m.tool_call === true && m.toolcall === true, `${id} tool_call/toolcall 双写`)
  ok(m.reasoning === true && typeof m.attachment === "boolean", `${id} 顶层 reasoning/attachment 存在`)
  ok(m.api?.id === id, `${id} api.id 正确`)
  ok(m.free === false, `${id} free=false（消耗积分）`)
  ok(
    ["text", "image", "audio", "video", "pdf"].every((k) => typeof m.capabilities.output[k] === "boolean"),
    `${id} output 五类布尔`,
  )
}
const { rawCredentialOf } = await import(pathToFileURL(join(root, "src/credential.mjs")).href)
ok(rawCredentialOf({ key: "csk_new", access: "csk_old" }) === "csk_new", "凭据读取 key 优先")
const unknownEntry = liveModelEntry({ id: "unknown-check" })
ok(unknownEntry.capabilities.reasoning === false && Object.keys(unknownEntry.variants ?? {}).length === 0, "unknown live entry reasoning=false + empty variants (0.1.15)")

console.log("invariants: real behavior tests")
const testFiles = ["round6", "round7", "round8", "round9", "round10", "round11", "round12", "round13", "round14", "round15", "round16", "round17", "round18", "round19", "round20", "round21", "round22", "round23", "round24", "round25", "round26", "round27", "round28", "round29", "round30", "round31", "round32", "round33", "round34", "round35", "round36", "round37", "round38", "round39", "round40", "round41", "round42", "round43", "round44", "round45"].map((name) => `tests/${name}.test.mjs`)
// 父进程不能预置 NODE_TEST_CONTEXT：那会让 node --test 跳过全部测试文件。
// node --test 自身会给测试子进程设置该标记，guard/invite 的测试门控仍按真实测试语义生效。
const testEnv = { ...process.env }
delete testEnv.NODE_TEST_CONTEXT
const testRun = spawnSync(process.execPath, ["--test", ...testFiles], {
  cwd: root,
  env: testEnv,
  stdio: "inherit",
})
if (testRun.error) console.error(testRun.error)
ok(testRun.status === 0, `round6-round45 真实行为回归（${testFiles.length} 文件）`)

console.log("hygiene")
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (name === "node_modules" || name === ".git") return []
    if (statSync(p).isDirectory()) return walk(p)
    return [p]
  })
// 只扫 package.json.files 里确实存在的交付项：src/index/README/CHANGELOG/LICENSE。
// tests/ 下的本机夹具与探针不属于交付面，绝不纳入 hygiene。
const files = (Array.isArray(pkg.files) ? pkg.files : [])
  .filter((entry) => typeof entry === "string")
  .flatMap((entry) => {
    const p = join(root, entry)
    if (!existsSync(p)) return []
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
const rel = (f) => f.replace(root, "")
const localPath = /[A-Za-z]:\\\\?(Users|DSH)|\/Users\/[a-z]/
const realSecret = /csk_[A-Za-z0-9]{24,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/
for (const f of files) {
  const text = readFileSync(f, "utf8")
  ok(!localPath.test(text), `无本机绝对路径：${rel(f)}`)
  ok(!realSecret.test(text), `无真实凭据：${rel(f)}`)
  ok(!/console\.(log|error|warn)\(/.test(text), `运行时无调试输出：${rel(f)}`)
  ok(!text.includes("\uFFFD"), `无 UTF-8 替换字符：${rel(f)}`)
}

console.log(fails.length === 0 ? "\nCHECK PASS" : `\nCHECK FAIL (${fails.length})`)
process.exit(fails.length === 0 ? 0 : 1)