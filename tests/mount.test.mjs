// tests/mount.test.mjs —— 入口结构：只导出两个符号、九钩子形状、config 模型非空
import { test } from "node:test"
import assert from "node:assert/strict"

import * as entry from "../index.mjs"

test("入口只导出 CroliPlusPlugin 与 _internal", () => {
  const exported = Object.keys(entry).sort()
  assert.deepEqual(exported, ["CroliPlusPlugin", "_internal"])
})

test("插件工厂返回 config / auth / provider 与 chat.headers", async () => {
  const plugin = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth, "object")
  assert.equal(typeof plugin.provider, "object")
  assert.equal(typeof plugin["chat.headers"], "function")
  assert.equal(plugin.auth.provider, "croli")
  assert.ok(Array.isArray(plugin.auth.methods) && plugin.auth.methods.length >= 3)
  for (const key of ["refresh", "loader", "usage", "checkin"]) {
    assert.equal(typeof plugin.auth[key], "function", `缺 ${key}`)
  }
  assert.equal(typeof plugin.provider.models, "function")
})

test("config 声明 provider 且模型表非空", async () => {
  const plugin = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  const cfg = {}
  await plugin.config(cfg)
  assert.ok(cfg.provider.croli)
  assert.ok(Object.keys(cfg.provider.croli.models).length > 0)
  assert.equal(cfg.provider.croli.api, "https://ds.croli.net/v1")
})

test("cardActions 为 true 时才给签到按钮", async () => {
  const without = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  assert.equal(without.auth.action, undefined)
  const withActions = await entry.CroliPlusPlugin({ magpie: { option: () => undefined, cardActions: true } }, {})
  assert.equal(typeof withActions.auth.action, "function")
})

test("选项默认值与实时读取一致", async () => {
  const plugin = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  const options = plugin.auth.options
  assert.ok(options.some((o) => o.key === "autoCheckin" && o.default === false && o.placement === "top"))
  assert.ok(options.some((o) => o.key === "includeUsage" && o.default === true))
  assert.ok(options.some((o) => o.key === "invite" && o.default === false))
})

test("provider.models 没有凭据时回退静态表", async () => {
  const plugin = await entry.CroliPlusPlugin({ magpie: { option: () => undefined } }, {})
  const models = await plugin.provider.models({ models: {} }, { auth: null })
  assert.ok(models["gpt-6.1-sol"])
  assert.ok(models["claude-opus-5.5"])
})
