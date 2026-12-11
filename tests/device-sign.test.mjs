// tests/device-sign.test.mjs —— 设备签名：规范串、头形状、无凭据与损坏凭据出口
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto"

import {
  deviceIdOf,
  deviceSignHeaders,
  loadDeviceIdentity,
  readCredentialFromWindows,
  resetDeviceIdentityCache,
} from "../src/device-sign.mjs"

function pkcs8Of(key) {
  return key.export({ format: "der", type: "pkcs8" }).toString("base64")
}

function identityOf() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return { key: privateKey, publicKey, deviceId: deviceIdOf(publicKey), pkcs8: pkcs8Of(privateKey) }
}

test("deviceIdOf 是 0x04||X||Y 的 sha256 hex", () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const jwk = publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([Buffer.from("04", "hex"), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")])
  assert.equal(deviceIdOf(publicKey), createHash("sha256").update(raw).digest("hex"))
})

test("四个设备头形状正确，签名可被公钥验证", () => {
  const identity = identityOf()
  const sk = "csk_test_123"
  const body = JSON.stringify({ model: "gpt-6.1-sol" })
  const url = "https://ds.croli.net/v1/chat/completions"
  const headers = deviceSignHeaders({
    sk,
    method: "post",
    url: `${url}?trace=1`,
    body,
    identity,
    now: () => 1_700_000_000_000,
    nonce: () => "a".repeat(32),
  })
  assert.equal(headers["x-croli-device-id"], identity.deviceId)
  assert.equal(headers["x-croli-timestamp"], "1700000000")
  assert.equal(headers["x-croli-nonce"], "a".repeat(32))

  const canonical = [
    "POST",
    "/v1/chat/completions",
    "1700000000",
    "a".repeat(32),
    createHash("sha256").update(body).digest("hex"),
    createHash("sha256").update(sk).digest("hex"),
  ].join("\n")
  const ok = verify("sha256", Buffer.from(canonical), { key: identity.publicKey, dsaEncoding: "der" }, Buffer.from(headers["x-croli-signature"], "base64url"))
  assert.equal(ok, true)
})

test("没有本机凭据时抛 croli_device_credential_missing", () => {
  assert.throws(
    () => deviceSignHeaders({ sk: "csk_x", method: "GET", url: "https://ds.croli.net/v1/models", identity: null }),
    (error) => error.code === "croli_device_credential_missing",
  )
})

test("缺 sk 时抛 croli_gateway_key_missing", () => {
  const identity = identityOf()
  assert.throws(
    () => deviceSignHeaders({ sk: "", method: "GET", url: "https://ds.croli.net/v1/models", identity }),
    (error) => error.code === "croli_gateway_key_missing",
  )
})

test("凭据损坏给可读文案并进负缓存（防 spawn 风暴），refresh 是立即恢复出口", () => {
  resetDeviceIdentityCache()
  let spawns = 0
  const exec = () => { spawns++; return "MIIBAAAAAABROKEN" }
  assert.throws(
    () => loadDeviceIdentity({ exec, platform: "win32", env: {} }),
    (error) => error.code === "device_key_corrupt" && /重新打开 Croli 客户端/.test(error.message),
  )
  assert.equal(loadDeviceIdentity({ exec, platform: "win32", env: {} }), null)
  assert.equal(spawns, 1)
  assert.throws(
    () => loadDeviceIdentity({ exec, platform: "win32", env: {}, refresh: true }),
    (error) => error.code === "device_key_corrupt",
  )
  resetDeviceIdentityCache()
})

test("非 Windows 平台静默返回 null", () => {
  assert.equal(readCredentialFromWindows({ platform: "linux" }), null)
})

test("CROLI_DEVICE_KEY_DISABLE=1 时返回 null", () => {
  assert.equal(loadDeviceIdentity({ platform: "win32", env: { CROLI_DEVICE_KEY_DISABLE: "1" } }), null)
})
