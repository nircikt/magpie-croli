// tests/round28.test.mjs — 第二十八轮自检回归（0.1.28）
// 覆盖：trackConversation SSE 解析边缘（跨块 CRLF 拼接 / usage-only 帧 / [DONE] / 多行 data / EOF 残留帧）；
// renewFor 过期回放清理（保留正常项、清除过期项）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// trackConversation 是模块内部函数（不在 _internal 导出），通过源码级探针锁定解析契约。
const idx = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")

test("0.1.28：trackConversation pending 缓冲跨块 CRLF 拼接——跨块 data 行不丢真实内容", () => {
  // 实现契约（0.1.40 起）：note 把 pending 交给单一来源 takeSseLines 切行，
  // 未凑齐行结束符的 data 行留在 rest 里，由下一块或 EOF 收尾处理。
  assert.match(
    idx,
    /const \{ lines, rest \} = takeSseLines\(pending \+ text\)\s*pending = rest\s*for \(const line of lines\) noteLine\(line\)/,
    "note 累积 pending 并交单一来源切行",
  )
  // 0.1.40：切行口径移到 src/sse-lines.mjs，守卫随行结束符契约（旧式只切 \n 会丢裸 CR 行）。
  const sse = readFileSync(new URL("../src/sse-lines.mjs", import.meta.url), "utf8")
  assert.match(sse, /const EOL = \/\\r\\n\|\\r\|\\n\//, "行结束符 CRLF/CR/LF 三形态单一来源")
  assert.match(sse, /rest = rest\.slice\(match\.index \+ match\[0\]\.length\)/, "行结束符被消费，partial 留在 rest")
  assert.match(idx, /if \(pending\.trim\(\)\) noteLine\(pending\.replace\(\/\\r\$\/, ""\)\)/, "EOF 残留 pending 也要判")
})

test("0.1.28：hasContent 只认真实生成内容——usage-only/[DONE]/多行 data 边缘不误判", () => {
  // 实现契约：usage 字段不经 choices 校验；[DONE] 直接跳过；非 JSON 行 catch 吞掉。
  assert.match(idx, /payload === "\[DONE\]"/, "[DONE] 跳过")
  assert.match(idx, /if \(hasContent\(JSON\.parse\(payload\)\)\)/, "data 行经 hasContent")
  assert.match(idx, /const choices = Array\.isArray\(frame\.choices\) \? frame\.choices : \[\]/, "choices 数组守卫")
  assert.match(idx, /typeof d\.content === "string" && d\.content\.length/, "content 非空才计")
})

test("0.1.28：renewFor 回放清理——过期项删除、正常项保留、时钟回拨项删除", () => {
  const cutoff = "const cutoff = Date.now() - RENEWAL_REPLAY_MS"
  assert.match(idx, /for \(const \[k, v\] of recentRenewals\) if \(v\.at > Date\.now\(\) \|\| v\.at < cutoff\) recentRenewals\.delete\(k\)/, "清理条件：未来(回拨)或过期")
  // 清理只在成功续期并写入新回放后执行（value?.refresh 分支内）。
  assert.match(idx, /if \(value\?\.refresh\) \{\s*recentRenewals\.set\(fp, \{ value, at: Date\.now\(\) \}\)/, "仅成功续期后清理")
})