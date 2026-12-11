// src/sse-lines.mjs —— SSE 行切分的单一来源
//
// WHATWG SSE 规范：行以 CRLF、CR 或 LF 结束。旧实现两处都只按 "\n" 切：
// 裸 CR 流永远切不出完整行，trackConversation 在 EOF 把整段多帧缓冲当一行 JSON.parse
// 失败 → sawContent 恒 false → 首聊上报静默丢失（0.1.40 修复）。
// 看门狗与首聊判定必须用同一口径，否则同一条流在两条路径上行为不一致。

const EOL = /\r\n|\r|\n/

/** 从缓冲里取出所有完整行（行结束符已消费），返回 { lines, rest }。 */
export function takeSseLines(buffer) {
  const lines = []
  let rest = String(buffer ?? "")
  let match
  while ((match = EOL.exec(rest))) {
    lines.push(rest.slice(0, match.index))
    rest = rest.slice(match.index + match[0].length)
  }
  return { lines, rest }
}