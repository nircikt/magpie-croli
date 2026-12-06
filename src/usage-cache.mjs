// src/usage-cache.mjs —— 额度读数的 SWR 缓存
//
// 成功 60 秒、失败 5 秒；有旧值立即返回并后台单飞刷新，没有旧值才有界等待。
// key 必须是账号身份（uid 指纹），不能是显示名。

export function createUsageCache({ ttlMs = 60_000, failTtlMs = 5_000, now = Date.now } = {}) {
  const entries = new Map()

  const fresh = (entry) => entry && now() - entry.at < (entry.ok ? ttlMs : failTtlMs)

  return {
    async read(key, loader, { timeoutMs = 10_000 } = {}) {
      const k = String(key)
      const entry = entries.get(k)
      if (fresh(entry)) return entry.value
      const load = (async () => {
        try {
          const value = await loader()
          entries.set(k, { ok: true, value, at: now() })
          return value
        } catch (error) {
          const stale = entries.get(k)
          entries.set(k, { ok: false, value: error, at: now() })
          if (stale && stale.ok) return stale.value
          throw error
        }
      })()
      entries.set(k, { ...(entry ?? {}), pending: load })
      const timeout = new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("额度接口等待超时"), { status: 504 })), timeoutMs))
      try {
        return await Promise.race([load, timeout])
      } finally {
        const current = entries.get(k)
        if (current?.pending === load) entries.set(k, { ...current, pending: undefined })
      }
    },
    clear(key) {
      entries.delete(String(key))
    },
  }
}
