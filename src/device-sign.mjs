// src/device-sign.mjs —— Croli 网关设备签名（客户端 0.0.18+ 强制）
//
// 网关在 `Authorization: Bearer csk_...` 之外要求四个头：
//   x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature
// 缺一个回 403 missing_signature，签名串不对回 bad_signature。
//
// 设备身份来自官方客户端在本机注册的 ECDSA P-256 私钥，
// 存在 Windows 凭据管理器 `secret:free-device-key.croli`（UTF-16LE 的 PKCS#8 base64）。
// device_id = sha256(0x04||X||Y) 的 hex。
//
// 签名串六行，`\n` 连接、末尾不加换行：
//   <METHOD 大写> <pathname 不含 query> <Unix 秒> <nonce hex 32> <sha256(body) hex> <sha256(csk_) hex>
// 签名 = base64url(DER 编码的 ECDSA P-256/SHA-256)。
//
// 私钥绝不落盘：不做磁盘缓存，只在进程内备忘录。

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto"
import { execFileSync } from "node:child_process"

export const CREDENTIAL_TARGET = "secret:free-device-key.croli"

const POWERSHELL_READ = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class CroliCredRead {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public IntPtr UserName;
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return Encoding.Unicode.GetString(b);
    } finally { CredFree(p); }
  }
}
"@
$value = [CroliCredRead]::Read("${CREDENTIAL_TARGET}")
if ([string]::IsNullOrWhiteSpace($value)) { exit 3 }
[Console]::Out.Write($value)
`

/** 从 Windows 凭据管理器读出 PKCS#8 base64；失败返回 null。 */
export function readCredentialFromWindows({ exec = execFileSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return null
  const script = POWERSHELL_READ.replace("${CREDENTIAL_TARGET}", CREDENTIAL_TARGET)
  try {
    const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
      env,
    })
    const value = String(out || "").trim()
    return value.startsWith("M") ? value : null
  } catch {
    return null
  }
}

function sha256hex(data) {
  return createHash("sha256").update(data).digest("hex")
}

/** 未压缩公钥点（0x04||X||Y）的 SHA-256 hex。 */
export function deviceIdOf(publicKey) {
  const jwk = publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([
    Buffer.from("04", "hex"),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  return sha256hex(raw)
}

function identityFromPkcs8(b64) {
  const key = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" })
  const publicKey = createPublicKey(key)
  return { key, publicKey, pkcs8: b64, deviceId: deviceIdOf(publicKey) }
}

const CORRUPT_CREDENTIAL_MESSAGE =
  "本机设备凭据无法解析（凭据管理器里的 secret:free-device-key.croli 不是可用的 PKCS#8 ECDSA 私钥）。" +
  "请重新打开 Croli 客户端并登录一次以重新注册设备，然后重试。" +
  "这不是账号或网关 Key 失效。"

function corruptCredentialError(cause) {
  const error = new Error(CORRUPT_CREDENTIAL_MESSAGE, { cause: cause instanceof Error ? cause : undefined })
  error.code = "device_key_corrupt"
  return error
}

let memo = null
// 无客户端/凭据损坏的机器：负结果也缓存一小段时间，避免每个请求同步 spawn
// powershell.exe + Add-Type C# 编译（冷 JIT 可达秒级，阻塞事件循环）。
const NEGATIVE_TTL_MS = 60_000
let negativeUntil = 0

/**
 * 读取本机设备身份。进程内缓存一次；无凭据时负缓存 60s。
 * CROLI_DEVICE_KEY_DISABLE=1 时返回 null（CI/测试用）。
 */
export function loadDeviceIdentity({ exec, env = process.env, platform = process.platform, refresh = false } = {}) {
  if (env?.CROLI_DEVICE_KEY_DISABLE === "1") return null
  const now = Date.now()
  if (!refresh) {
    if (memo) return memo
    if (negativeUntil > now && negativeUntil - now <= NEGATIVE_TTL_MS) return null
  }
  const b64 = readCredentialFromWindows({ exec, env, platform })
  if (!b64) {
    negativeUntil = now + NEGATIVE_TTL_MS
    return null
  }
  let identity
  try {
    identity = identityFromPkcs8(b64)
  } catch (error) {
    // 0.1.8：损坏也进负缓存——否则每请求同步 spawn powershell（实测 164-200ms/次，冷 JIT 秒级），
    // 且签名先于 guard 限流，封禁/冷却拦不住风暴。refresh:true / resetDeviceIdentityCache 是立即恢复出口。
    negativeUntil = now + NEGATIVE_TTL_MS
    throw corruptCredentialError(error)
  }
  memo = identity
  return identity
}

export function resetDeviceIdentityCache() {
  memo = null
  negativeUntil = 0
}

/**
 * 生成一次请求的四个设备头。
 * identity 显式传 null 表示「没有凭据」，不回退到本机凭据。
 */
export function deviceSignHeaders({ sk, method, url, body, identity, now = Date.now, nonce = () => randomBytes(16).toString("hex") }) {
  const device = identity === undefined ? loadDeviceIdentity() : identity
  if (!device) {
    const error = new Error("未找到 Croli 设备凭据：请先安装并登录 Croli 官方客户端（secret:free-device-key.croli）")
    error.code = "croli_device_credential_missing"
    throw error
  }
  if (!sk) {
    const error = new Error("缺少 Croli 网关 Key")
    error.code = "croli_gateway_key_missing"
    throw error
  }
  const pathname = new URL(url).pathname
  const timestamp = String(Math.floor(now() / 1000))
  const nonceHex = nonce()
  const bodyBytes = body == null
    ? Buffer.alloc(0)
    : typeof body === "string"
      ? Buffer.from(body, "utf8")
      : Buffer.isBuffer(body)
        ? body
        : body instanceof ArrayBuffer
          ? Buffer.from(body)
          : ArrayBuffer.isView(body)
            ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
            : Buffer.alloc(0) // 0.1.14：ReadableStream 等无法同步签名，降级空体签名，不让 Node TypeError 泄漏给用户。
  const canonical = [
    String(method || "POST").toUpperCase(),
    pathname,
    timestamp,
    nonceHex,
    sha256hex(bodyBytes),
    sha256hex(Buffer.from(sk, "utf8")),
  ].join("\n")
  const signature = sign("sha256", Buffer.from(canonical, "utf8"), {
    key: device.key,
    dsaEncoding: "der",
  }).toString("base64url")
  return {
    "x-croli-device-id": device.deviceId,
    "x-croli-timestamp": timestamp,
    "x-croli-nonce": nonceHex,
    "x-croli-signature": signature,
  }
}
