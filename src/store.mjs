// src/store.mjs —— 插件自己的小型持久化（只在 ~/.cache/magpie 下）
//
// 文件名一律带账号指纹（<前缀>-<uid 指纹>.json），绝不把 per-account 状态放模块级变量。
// 写入用独立临时名 + 原子替换。

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function cacheDir() {
  return join(homedir(), ".cache", "magpie")
}

export function fileOf(prefix, tag) {
  // 0.1.7：消毒 prefix/tag——导出函数不得让 "../" 逃出 cache 目录（生产调用方全传 16-hex 指纹）。
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, "_")
  const safeTag = String(tag).replace(/[^a-zA-Z0-9_-]/g, "_")
  return join(cacheDir(), `${safePrefix}-${safeTag}.json`)
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    mkdirSync(cacheDir(), { recursive: true })
    const body = JSON.stringify(value)
    // 0.1.14：与上次内容相同就不写盘——takeChatSlot + noteGuardSuccess 每次成功对话两次同步写，
    // 其中第二次（以及稳态下的每一次 backoff 清零）内容完全没变，白白阻塞事件循环。
    try {
      if (readFileSync(file, "utf8") === body) return true
    } catch {}
    writeFileSync(tmp, body, { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    // 0.1.8：写/rename 失败不留 tmp 残骸。
    try { rmSync(tmp, { force: true }) } catch {}
    return false
  }
}

export function removeFile(file) {
  try {
    rmSync(file, { force: true })
  } catch {}
}
