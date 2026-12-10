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
      // 失败条目绝不能当成功值返回：否则宿主拿到 Error 对象，显示 "undefined 积分"。
      // 失败冷却期内直接把错误抛回去（不重打上游），5s 过期后才真正重试。
      // pending 期间也不返回旧值：让并发调用者等同一个 load（单飞）。
      if (fresh(entry) && !entry.pending) {
        if (entry.ok) return entry.value
        throw entry.value
      }
      if (entry?.pending) {
        const timer = new Promise((_, reject) => {
          const t = setTimeout(() => reject(Object.assign(new Error("额度接口等待超时"), { status: 504 })), timeoutMs)
          t.unref?.()
        })
        return await Promise.race([entry.pending, timer])
      }
      const load = (async () => {
        try {
          const value = await loader()
          // 成功后清掉 lastGood 之外的失败态；lastGood 供后续失败 SWR 回退。
          entries.set(k, { ok: true, value, at: now(), lastGood: value })
          return value
        } catch (error) {
          const stale = entries.get(k)
          // 保留最后一次成功值：连续失败 >failTtl 时仍能 SWR 回退，不丢旧余额。
          const lastGood = stale?.lastGood ?? (stale?.ok ? stale.value : undefined)
          entries.set(k, { ok: false, value: error, at: now(), lastGood })
          if (lastGood !== undefined) return lastGood
          throw error
        }
      })()
      // 保留原 ok/lastGood 值：SWR 失败时要用它识别"有旧值可回退"。pending 只做单飞标记。
      entries.set(k, { ...(entry ?? {}), pending: load })
      // 超时只让本次等待者拿到 504，绝不清 pending：后台 load 仍在跑，
      // 清掉会让后来的调用者发起第二个并发 load，打破单飞（后完成者覆盖前者）。
      // load settle 时会用不含 pending 的新对象覆盖本条目，自然完成清理。
      const timer = new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error("额度接口等待超时"), { status: 504 })), timeoutMs)
        t.unref?.()
      })
      return await Promise.race([load, timer])
    },
    clear(key) {
      entries.delete(String(key))
    },
  }
}
