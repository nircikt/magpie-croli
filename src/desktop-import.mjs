// src/desktop-import.mjs —— 读本机 Croli 客户端的登录态
//
// 客户端把 Clerk 会话写在：
//   Windows: %APPDATA%\croli\auth.json
//   macOS:   ~/Library/Application Support/Croli/auth.json
//   Linux:   ~/.config/croli/auth.json
// 字段是 access_token / refresh_token / expires_at（Unix 秒）。
// 只读不删；轮换写回时保留文件里的其它字段。

import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export function defaultCroliAuthFiles(env = process.env, platform = process.platform) {
  if (env.CROLI_AUTH_FILE) return [env.CROLI_AUTH_FILE]
  const files = []
  if (env.APPDATA) files.push(join(env.APPDATA, "croli", "auth.json"))
  if (platform === "darwin") files.push(join(homedir(), "Library", "Application Support", "Croli", "auth.json"))
  files.push(join(homedir(), ".config", "croli", "auth.json"))
  return [...new Set(files)]
}

/** 读第一个存在的登录文件；返回 { document, source }，都不存在返回 null。 */
export async function readDesktopAuth({ authFile, env = process.env, platform = process.platform } = {}) {
  const files = authFile ? [authFile] : defaultCroliAuthFiles(env, platform)
  for (const file of files) {
    try {
      const document = JSON.parse(await readFile(file, "utf8"))
      // 0.1.8：数组也是 typeof object——畸形登录态视同不存在，不把数组当会话用/写回。
      if (document && typeof document === "object" && !Array.isArray(document)) return { document, source: file }
    } catch {}
  }
  return null
}

/**
 * 把 Clerk 轮换后的新会话写回本机登录文件（原子替换，保留其它字段）。
 * 只在文件已存在时写，绝不创建新文件覆盖别处。
 */
export async function persistDesktopAuth({ accessToken, refreshToken, expiresAt }, { env = process.env, platform = process.platform } = {}) {
  const found = await readDesktopAuth({ env, platform })
  if (!found) return false
  const next = {
    ...found.document,
    access_token: accessToken,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
  }
  const tmp = `${found.source}.${process.pid}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    await rename(tmp, found.source)
    return true
  } catch {
    // 0.1.8：rename 失败不留 tmp 残骸在客户端配置目录。
    await rm(tmp, { force: true }).catch(() => {})
    return false
  }
}
