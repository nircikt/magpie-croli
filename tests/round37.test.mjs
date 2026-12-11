// tests/round37.test.mjs — 第三十七轮自检回归（0.1.37）
// 覆盖：loader.fetch 的 isChat 判定不认 URL 对象——forwardRequest/gatewayUrl 接受
// `new URL(CHAT)` 并正常转发，但 loader 只读 `fetchInput.url`（URL 对象上是 undefined），
// new URL("") 抛错被吞 → isChat=false → 首聊上报静默丢失（opsHome 调用 0）。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { CroliPlusPlugin } from "../index.mjs"
import { BASE } from "../src/context.mjs"
import { OPS_HOME_URL } from "../src/croli-account.mjs"

const CHAT = `${BASE}/chat/completions`
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const uidFor = (label) => `r37-${label}-${process.pid}-${Date.now()}`

async function fire(label, input, { content = "hi" } = {}) {
  const counts = { chat: 0, opsHome: 0, other: 0 }
  const fetchImpl = async (u) => {
    const s = String(u)
    if (s.startsWith(OPS_HOME_URL)) {
      counts.opsHome++
      return new Response(JSON.stringify({ programs: [] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (s.includes("/chat/completions")) {
      counts.chat++
      const body = content ? `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\ndata: [DONE]\n\n` : "data: [DONE]\n\n"
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (s.includes("/models")) {
      counts.other++
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    counts.other++
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await CroliPlusPlugin({ magpie: { option: (_p, k) => k === "autoCheckin" } }, { fetch: fetchImpl })
  const uid = uidFor(label)
  const auth = { key: "csk_test", refresh: "", expires: Date.now() + 600000, uid, metadata: { userId: uid, croliAccessToken: `h.${b64({ sub: uid })}.s` } }
  const loader = await plugin.auth.loader(async () => auth)
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "DeepSeek-V4.1-Flash", stream: true, messages: [{ role: "user", content }] }) }
  const res = await loader.fetch(input, init)
  await res.arrayBuffer()
  await new Promise((r) => setTimeout(r, 200))
  return counts
}

test("0.1.37：URL 对象与字符串 input 都触发首聊上报（opsHome>=1）", async () => {
  const byString = await fire("string", CHAT)
  assert.equal(byString.chat, 1, "字符串请求应正常转发")
  assert.ok(byString.opsHome >= 1, "字符串 input 应触发首聊上报")

  const byUrl = await fire("url", new URL(CHAT))
  assert.equal(byUrl.chat, 1, "URL 对象请求应正常转发（gatewayUrl 本就支持）")
  assert.ok(byUrl.opsHome >= 1, "URL 对象 input 也应触发首聊上报")
})

test("0.1.37：非对话路径（URL 对象 /v1/models）不误触首聊上报", async () => {
  const out = await fire("models", new URL(`${BASE}/models`))
  assert.ok(out.other >= 1)
  assert.equal(out.opsHome, 0, "非 chat/completions 不得合成首聊事件")
})

test("0.1.37：零内容 SSE 仍不合成首聊事件（反刷量闸门不回归）", async () => {
  const out = await fire("empty", new Request(CHAT, { method: "POST" }), { content: "" })
  assert.equal(out.opsHome, 0, "只有 [DONE] 的错误/空流不得领奖")
})