// tests/round45.test.mjs — 第四十五轮自检回归（0.1.45）
// 覆盖：上游 /models 的 id 是外部输入，却被直接当目录对象的键（index.mjs `out[model.id] = …`）。
// 实测危害：① `__proto__` 触发 Object.prototype 的 accessor → 不建自有属性而是改目录原型，
// 该模型静默丢失；若它是唯一条目 → Object.keys(out).length===0 → 整个上游目录被当空目录回落静态表。
// ② `toString`/`hasOwnProperty` 作键覆盖对象方法（typeof 变 object）→ 宿主字符串化/判存在即 TypeError。
// ③ `constructor` 作键覆盖 constructor。
// 修复两道：入口 context.isSafeModelId 丢弃危险 id（单一来源）+ index.mjs 用 defineProperty 写自有数据属性兜底。
process.env.NODE_TEST_CONTEXT ||= "1"
process.env.CROLI_DEVICE_KEY_DISABLE = "1"
import { test } from "node:test"
import assert from "node:assert/strict"
import { CroliPlusPlugin } from "../index.mjs"
import { fetchLiveModels } from "../src/croli.mjs"
import { isSafeModelId, staticModels, MODEL_SPECS } from "../src/context.mjs"

const DANGEROUS = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__defineGetter__", "__lookupSetter__"]
let seq = 0
// 每例独立 uid + key：目录有 catalogLock 回放缓存，共用凭据会回放首次结果污染取证
const authOf = (tag) => {
  const uid = `r45-${tag}-${process.pid}-${Date.now()}-${seq++}`
  return { key: `csk_${uid}`, refresh: "", expires: Date.now() + 600_000, uid, metadata: { userId: uid } }
}
const modelsFetch = (ids) => async (input) => {
  const u = String(typeof input === "string" ? input : input?.url ?? "")
  if (u.endsWith("/models")) {
    return new Response(JSON.stringify({ data: ids.map((id) => ({ id, name: `N-${id}`, owned_by: "croli" })) }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
}
async function catalogOf(ids, tag) {
  const auth = authOf(tag)
  const fetchImpl = modelsFetch(ids)
  const live = await fetchLiveModels(auth, { fetchImpl, deviceIdentity: null })
  const plugin = await CroliPlusPlugin({ magpie: { option: () => false, cardActions: false } }, { fetch: fetchImpl })
  const out = await plugin.provider.models({}, { auth })
  return { live, out }
}

test("0.1.45：isSafeModelId 拒绝 Object.prototype 上的全部键名，放行正常 id", () => {
  for (const id of DANGEROUS) assert.equal(isSafeModelId(id), false, `${id} 必须判不安全`)
  for (const bad of ["", "   ", null, undefined, 42, {}, []]) assert.equal(isSafeModelId(bad), false, `${JSON.stringify(bad)} 必须判不安全`)
  for (const spec of MODEL_SPECS) assert.equal(isSafeModelId(spec.id), true, `内置 ${spec.id} 必须放行`)
  assert.equal(isSafeModelId("some-new-model-2026"), true)
  assert.equal(isSafeModelId("prototype"), true, "prototype 不在 Object.prototype 上，作普通键无害")
})

test("0.1.45：fetchLiveModels 在入口丢弃危险 id，正常模型与去重/UNUSABLE 不回归", async () => {
  const auth = authOf("filter")
  const live = await fetchLiveModels(auth, { fetchImpl: modelsFetch([...DANGEROUS, "gpt-6-luna", "gpt-6-luna", "grok-4.6", "brand-new-model"]), deviceIdentity: null })
  assert.deepEqual(live.map((m) => m.id), ["gpt-6-luna", "brand-new-model"])
})

test("0.1.45：危险 id 不再改目录原型、不再覆盖对象方法、正常模型不丢", async () => {
  for (const id of DANGEROUS) {
    const { out } = await catalogOf([id, "gpt-6-luna"], `proto-${id}`)
    assert.equal(Object.getPrototypeOf(out), Object.prototype, `${id} 不得改目录原型`)
    assert.equal(typeof out.toString, "function", `${id} 不得覆盖 toString`)
    assert.equal(typeof out.hasOwnProperty, "function", `${id} 不得覆盖 hasOwnProperty`)
    assert.ok(Object.prototype.hasOwnProperty.call(out, "gpt-6-luna"), "正常模型必须仍在目录里")
    assert.equal(Object.prototype.hasOwnProperty.call(out, id), false, `${id} 不得进目录`)
    assert.equal(out[Symbol.for("magpie.fellBack")], undefined, "有正常模型时不得标 fellBack")
  }
})

test("0.1.45：只有危险 id 时如实回落静态表（不污染、不假称 live 成功）", async () => {
  const { live, out } = await catalogOf(["__proto__", "toString"], "only-bad")
  assert.deepEqual(live, [])
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal(typeof out.toString, "function")
  assert.equal(out[Symbol.for("magpie.fellBack")], true, "空 live 目录必须显式标 fellBack")
  assert.deepEqual(Object.keys(out).sort(), Object.keys(staticModels()).sort())
})

test("0.1.45：正常 live 目录合并静态表不回归（已知模型保静态能力，未知模型取保守默认）", async () => {
  const { out } = await catalogOf(["gpt-6-luna", "brand-new-model"], "merge")
  const known = out["gpt-6-luna"]
  assert.equal(known.name, "GPT-6 Luna")
  assert.equal(known.tool_call, true)
  assert.equal(known.toolcall, true)
  assert.equal(known.limit.context, 1_050_000)
  assert.equal(known.capabilities.input.image, true, "静态 vision 能力必须保留")
  const fresh = out["brand-new-model"]
  assert.equal(fresh.tool_call, true)
  assert.equal(fresh.capabilities.reasoning, false)
  assert.deepEqual(fresh.variants, {})
  assert.equal(fresh.limit.context, 1_000_000)
})

test("0.1.45：目录键是自有可枚举数据属性（defineProperty 兜底，非原型 accessor）", async () => {
  const { out } = await catalogOf(["gpt-6-luna"], "descriptor")
  const d = Object.getOwnPropertyDescriptor(out, "gpt-6-luna")
  assert.equal(d.enumerable, true)
  assert.equal(d.configurable, true)
  assert.equal(d.writable, true)
  assert.equal(typeof d.get, "undefined", "不得是 accessor")
  assert.ok(Object.keys(out).includes("gpt-6-luna"))
})