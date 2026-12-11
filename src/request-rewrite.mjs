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
      if (next) {
        body.model = next // 0.1.8：剥后空串不写回（model:"croli/" 曾发空模型上游）
        return true
      }
    }
    return false
  }
}

function applyStreamUsage(body) {
  let changed = false
  if (body.stream === true) {
    if (!body.stream_options || typeof body.stream_options !== "object" || Array.isArray(body.stream_options)) {
      body.stream_options = {}
      changed = true
    }
    if (body.stream_options.include_usage === undefined) {
      body.stream_options.include_usage = true
      changed = true
    }
  }
  return changed
}

export function ensureStreamUsage(body) {
  // 兼容两种用法：直接传入 body（历史 API），或作为 rewriteJsonBody 的 mutator 工厂。
  return body === undefined ? applyStreamUsage : applyStreamUsage(body)
}

/** 依次应用改写函数；只有 body 变化时返回新字符串。mutator 可返回 true 表示已改动，省去 before 序列化。 */
export function rewriteJsonBody(text, mutators = []) {
  const body = parseBody(text)
  if (!body) return text
  let changed = false
  for (const fn of mutators) {
    try {
      if (fn(body) === true) changed = true
    } catch {}
  }
  return changed ? JSON.stringify(body) : text
}

/**
 * 请求体解码：字符串原样，Uint8Array/Buffer/DataView/ArrayBuffer 按 UTF-8 解码。
 * 其它形状（ReadableStream、FormData、URLSearchParams…）返回 null，交调用方原样透传。
 * 0.1.41：旧实现只改 `typeof body === "string"`，宿主传字节体时模型前缀与
 * include_usage 双双丢失（deviceSignHeaders 早在 0.1.14 就已接受字节体，说明这形状真实存在）。
 */
export function jsonBodyTextOf(body) {
  if (typeof body === "string") return body
  try {
    if (body instanceof ArrayBuffer) return new TextDecoder().decode(body)
    if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  } catch {
    return null
  }
  return null
}

/** 字节体是否为空（GET/HEAD 用 Request/Uint8Array 传空体时须归一 undefined，否则被 fetch 拒）。 */
export function isEmptyByteBody(body) {
  if (body instanceof ArrayBuffer) return body.byteLength === 0
  return ArrayBuffer.isView(body) && body.byteLength === 0
}

/**
 * 与字符串体同口径地改写 JSON 请求体，保留原入参形状：
 * 字符串 → 字符串；字节体 → 改写后的 Uint8Array（未改写则返回原对象，零拷贝）。
 * 非 JSON 文本（二进制上传、multipart 等）一律原样返回，绝不重编码。
 */
export function rewriteJsonBodyPreservingShape(body, mutators = []) {
  const text = jsonBodyTextOf(body)
  if (text === null) return body
  const next = rewriteJsonBody(text, mutators)
  if (typeof body === "string") return next
  if (next === text) return body
  return new TextEncoder().encode(next)
}
