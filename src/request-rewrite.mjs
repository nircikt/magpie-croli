// src/request-rewrite.mjs —— 请求体的最小改写
//
// 只做两件事：去掉 magpie 带来的 `croli/` 模型前缀；流式请求补 include_usage。
// 工具 schema、messages、system 一律不动。改 body 后必须去掉 content-length（由调用方处理）。

function parseBody(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function stripModelPrefix(prefix) {
  const p = `${prefix}/`
  return (body) => {
    if (typeof body.model === "string" && body.model.startsWith(p)) {
      const next = body.model.slice(p.length)
      if (next) body.model = next // 0.1.8：剥后空串不写回（model:"croli/" 曾发空模型上游）
    }
  }
}

export function ensureStreamUsage(body) {
  if (body.stream === true) {
    body.stream_options = body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options) ? body.stream_options : {}
    if (body.stream_options.include_usage === undefined) body.stream_options.include_usage = true
  }
}

/** 依次应用改写函数；只有 body 变化时返回新字符串。 */
export function rewriteJsonBody(text, mutators = []) {
  const body = parseBody(text)
  if (!body) return text
  const before = JSON.stringify(body)
  for (const fn of mutators) {
    try {
      fn(body)
    } catch {}
  }
  const after = JSON.stringify(body)
  return before === after ? text : after
}
