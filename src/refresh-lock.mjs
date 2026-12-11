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
      // 0.1.29：clear() 作废在途后，旧代 inflight 仍在（其 finally 才删）——新调用方不得合并进
      // 被作废的旧代 promise 拿回旧凭据（gen 闸只挡 done 回放，挡不住 inflight 直返）。
      // 仅当 inflight 与当前代数一致才合并；否则落下去跑自己的 fn（新一代）。
      const curGen = gens.get(k) ?? 0
      if (running && running.gen === curGen) {
        // 0.1.12：inflight 合并也要「较新优先」——持更新一代凭据（minExpires 更新）的调用方不陪旧 refresh_token
        // 一起回退/失败。等旧在途 settles 后重评：够新则复用，否则跑自己的 fn（更新一代 token，不存在同 token 双消耗）。
        const inflightOlder = minExpires != null && running.minExpires != null && Number(running.minExpires) < Number(minExpires)
        if (!inflightOlder) return running.promise
        try {
          const v = await running.promise
          if (v && v.expires != null && Number(v.expires) >= Number(minExpires)) return v
        } catch {}
        // 旧在途 settle 后，同代更新的其它调用方可能已开新在途：再合并一次，
        // 避免多个更新调用方各自跑 fn 双消耗同一枚一次性 refresh_token。
        // 0.1.32：clear() 可能正好发生在上面 await 期间——此处必须按「当前代数」重判，
        // 不能沿用 await 前读到的旧 curGen。否则被 clear 作废后新起的在途（gen 已 bump）
        // 与旧 curGen 不等 → 两个较新代调用方都判定「无可合并」→ 各自跑 fn → 单飞契约破裂、
        // 同一枚一次性 refresh_token 被双消耗（第二次必 invalid_grant）。
        const again = inflight.get(k)
        const againGen = gens.get(k) ?? 0
        if (again && again !== running && again.gen === againGen) {
          const againOlder = minExpires != null && again.minExpires != null && Number(again.minExpires) < Number(minExpires)
          if (!againOlder) return again.promise
        }
      }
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
          // 0.1.13：只删自己的在途——较新优先路径下更新一代可能已覆盖 inflight，
          // 旧代 finally 无条件 delete 会把新代在途抹掉，后来者误判无在途而双消耗一次性 token。
          if (inflight.get(k)?.promise === promise) inflight.delete(k)
        }
      })()
      inflight.set(k, { promise, minExpires: minExpires ?? null, gen: myGen })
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
