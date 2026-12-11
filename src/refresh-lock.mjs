// src/refresh-lock.mjs —— 一次性 refresh_token 的并发闸
//
// Clerk 的 refresh_token 是一次性轮换的：同一账号同时刷新两次，第二次必 invalid_grant。
// 这里按 key 合并并发调用；成功的 Promise 回放一小段时间（宿主可能在同一毫秒问两次），
// 失败立即释放以便重试。

export function createRefreshLock({ replayMs = 60_000, now = Date.now } = {}) {
  const inflight = new Map()
  const done = new Map()

  return {
    async run(key, fn) {
      const k = String(key)
      const cached = done.get(k)
      // C2：回放也校验过期，不把已过期凭据回放最长 60s。
      if (cached && now() >= cached.at && now() - cached.at < replayMs && (!cached.value?.expires || Number(cached.value.expires) > now())) return cached.value
      const running = inflight.get(k)
      if (running) return running
      const promise = (async () => {
        try {
          const value = await fn()
          // A1：顺带清扫过期条目防无界增长；replayMs=0（checkinLock）不存纯垃圾。
          if (replayMs > 0) {
            done.set(k, { value, at: now() })
            for (const [dk, entry] of done) if (entry.at > now() || now() - entry.at >= replayMs) done.delete(dk)
          }
          return value
        } finally {
          inflight.delete(k)
        }
      })()
      inflight.set(k, promise)
      return promise
    },
    clear(key) {
      done.delete(String(key))
    },
    sweep() {
      const cutoff = now()
      for (const [k, entry] of done) {
        if (cutoff - entry.at >= replayMs) done.delete(k)
      }
    },
  }
}
