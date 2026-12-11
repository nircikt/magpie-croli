// scripts/check.mjs —— 交付前自检（skill §8 B2）
// 动态 import 真实源码做断言 + manifest/图标合法性 + 全源码无本机路径/真凭据。
import { readFileSync, readdirSync, statSync } from "node:fs"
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

const cfg = {}
await plugin.config(cfg)
ok(Object.keys(cfg.provider?.croli?.models ?? {}).length > 0, "未登录也给静态模型")

console.log("contract")
const { staticModels } = await import(pathToFileURL(join(root, "src/context.mjs")).href)
const models = staticModels()
ok(Object.keys(models).length > 0, "静态表非空")
for (const [id, m] of Object.entries(models)) {
  ok(m.tool_call === true && m.toolcall === true, `${id} tool_call/toolcall 双写`)
  ok(m.api?.id === id, `${id} api.id 正确`)
  ok(m.free === false, `${id} free=false（消耗积分）`)
  ok(
    ["text", "image", "audio", "video", "pdf"].every((k) => typeof m.capabilities.output[k] === "boolean"),
    `${id} output 五类布尔`,
  )
}
const { rawCredentialOf } = await import(pathToFileURL(join(root, "src/credential.mjs")).href)
ok(rawCredentialOf({ key: "csk_new", access: "csk_old" }) === "csk_new", "凭据读取 key 优先")

console.log("invariants 0.1.6-0.1.8")
const srcOf = (p) => readFileSync(join(root, p), "utf8")
ok(/if \(error && returned === state\)/.test(srcOf("src/oauth.mjs")), "oauth error branch state check")
ok(/expiresIn > 315_360_000/.test(srcOf("src/oauth.mjs")), "oauth expires_in cap")
ok(/timeoutMs = 30_000, signal/.test(srcOf("src/http.mjs")), "readBody hang timeout + signal")
ok(/now = Date\.now\(\), signal/.test(srcOf("src/guard.mjs")), "takeChatSlot cancel awareness")
ok(/t <= at && at - t < WINDOW_MS/.test(srcOf("src/guard.mjs")), "window rejects future stamps")
ok(/effectiveCooldownUntil/.test(srcOf("src/guard.mjs")), "cooldown rollback clamp")
ok(/if \(!response\.ok\) return response/.test(srcOf("index.mjs")), "trackConversation ok-only")
ok(/sawContent/.test(srcOf("index.mjs")), "zero-content stream not reported")
ok(/amount !== undefined && !Number\.isFinite\(amount\)/.test(srcOf("src/quota.mjs")), "quota per-field finite")
ok(/replace\(\/\[\^a-zA-Z0-9_-\]\/g, "_"\)/.test(srcOf("src/store.mjs")), "fileOf sanitize")
ok(/negativeUntil = now \+ NEGATIVE_TTL_MS\s*\n\s*throw corruptCredentialError/.test(srcOf("src/device-sign.mjs")), "corrupt negative cache")
ok(/!Array\.isArray\(body\.stream_options\)/.test(srcOf("src/request-rewrite.mjs")), "stream_options array guard")
ok(/now\(\) >= entry\.at/.test(srcOf("src/usage-cache.mjs")), "usage-cache rollback gate")
ok(/myGen === \(gens\.get\(k\) \?\? 0\)/.test(srcOf("src/usage-cache.mjs")), "usage-cache generation guard")

console.log("hygiene")
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return name === "node_modules" || name === ".git" ? [] : walk(p)
    return /\.(mjs|js|json|md)$/.test(name) ? [p] : []
  })
const files = walk(join(root, "src")).concat([join(root, "index.mjs")])
const localPath = /[A-Za-z]:\\\\?(Users|DSH)|\/Users\/[a-z]/
const realSecret = /csk_[A-Za-z0-9]{24,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/
for (const f of files) {
  const text = readFileSync(f, "utf8")
  ok(!localPath.test(text), `无本机绝对路径：${f.replace(root, "")}`)
  ok(!realSecret.test(text), `无真实凭据：${f.replace(root, "")}`)
  ok(!/console\.(log|error|warn)\(/.test(text), `运行时无调试输出：${f.replace(root, "")}`)
}

console.log(fails.length === 0 ? "\nCHECK PASS" : `\nCHECK FAIL (${fails.length})`)
process.exit(fails.length === 0 ? 0 : 1)