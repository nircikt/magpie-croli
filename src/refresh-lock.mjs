// src/refresh-lock.mjs —— 一次性 refresh_token 的并发闸
//
// Clerk 的 refresh_token 是一次性轮换的：同一账号同时刷新两次，第二次必 invalid_grant。
// 这里按 key 合并并发调用；成功的 Promise 回放一小段时间（宿主可能在同一毫秒问两次），
// 失败立即释放以便重试。

export function createRefreshLock({ replayMs = 60_000, now = Date.now } = {}) {
  const inflight = new Map()
  const done = new Map()
  // 0.1.10：per-key 代数闸——clear() 作废在途刷新时，旧 fn 成功后不得把已作废凭据写回 done 复活回放
  // （与 usage-cache 同款；一次性 refresh_token 回放已作废值会持续 401）。
  const gens = new Map()

  return {
    async run(key, fn, { minExpires } = {}) {
      const k = String(key)
      const cached = done.get(k)
      // C2：回放也校验过期，不把已过期凭据回放最长 60s。
      // 0.1.10：传入 minExpires（当前 auth.expires）比缓存新时不回放——否则 60s 内拿更新凭据来续期仍回放旧值，
      // 新导入的活 token/新 JWT 被旧值覆盖（renewFor 的 C5 较新优先被内层回放绕过）。
      const newerRequested = minExpires != null && cached?.value?.expires != null && Number(cached.value.expires) < Number(minExpires)
      if (cached && !newerRequested && now() >= cached.at && now() - cached.at < replayMs && (!cached.value?.expires || Number(cached.value.expires) > now())) return cached.value
      const running = inflight.get(k)
      if (running) return running
      const myGen = gens.get(k) ?? 0
      const promise = (async () => {
        try {
          const value = await fn()
          // A1：顺带清扫过期条目防无界增长；replayMs=0（checkinLock）不存纯垃圾。
          if (replayMs > 0 && myGen === (gens.get(k) ?? 0)) {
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
      const k = String(key)
      gens.set(k, (gens.get(k) ?? 0) + 1)
      done.delete(k)
    },
    sweep() {
      const cutoff = now()
      for (const [k, entry] of done) {
        if (cutoff - entry.at >= replayMs) done.delete(k)
      }
    },
  }
}
