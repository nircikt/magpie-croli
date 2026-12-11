// SWR quota cache: return last good immediately; refresh once in background.
export function createUsageCache({ ttlMs = 60_000, failTtlMs = 5_000, now = Date.now } = {}) {
  const entries = new Map()
  const gens = new Map()
  const fresh = (e) => e && now() >= e.at && now() - e.at < (e.ok ? ttlMs : failTtlMs)
  const wait = async (promise, timeoutMs) => {
    let timer
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("额度接口等待超时"), { status: 504 })), timeoutMs)
        timer.unref?.()
      })])
    } finally { clearTimeout(timer) }
  }
  return {
    async read(key, loader, { timeoutMs = 10_000 } = {}) {
      const k = String(key)
      const entry = entries.get(k)
      const lastGood = entry?.lastGood
      if (fresh(entry) && !entry.pending) {
        if (entry.ok) return entry.value
        if (lastGood !== undefined) return lastGood
        throw entry.value
      }
      if (entry?.pending) return lastGood !== undefined ? lastGood : wait(entry.pending, timeoutMs)
      const myGen = gens.get(k) ?? 0
      // Defer the loader until after installing pending; synchronous throws follow
      // exactly the same settlement path as asynchronous rejections.
      const load = Promise.resolve().then(loader).then((value) => {
        if (myGen === (gens.get(k) ?? 0)) entries.set(k, { ok: true, value, at: now(), lastGood: value })
        return value
      }, (error) => {
        if (myGen === (gens.get(k) ?? 0)) entries.set(k, { ok: false, value: error, at: now(), lastGood })
        if (lastGood !== undefined) return lastGood
        throw error
      })
      entries.set(k, { ...(entry ?? {}), pending: load })
      // SWR callers do not await this promise; always attach a rejection handler.
      load.catch(() => {})
      return lastGood !== undefined ? lastGood : wait(load, timeoutMs)
    },
    clear(key) {
      const k = String(key)
      gens.set(k, (gens.get(k) ?? 0) + 1)
      entries.delete(k)
    },
  }
}
