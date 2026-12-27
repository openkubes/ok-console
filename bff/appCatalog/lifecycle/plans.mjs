// App Catalog M2 §8.4: private plans, only in BFF memory (one replica), keyed by a random 128-bit ID, expiring after
// 10 minutes and taken exactly once. The browser receives only the ID and the safe preview.
import { randomBytes } from 'node:crypto'

export const PLAN_TTL_MS = 10 * 60_000
const MAX_PLANS = 200

export function createPlans({ now = () => Date.now(), ttlMs = PLAN_TTL_MS, max = MAX_PLANS } = {}) {
  const plans = new Map()
  const sweep = () => { for (const [id, plan] of plans) if (plan.expiresAt <= now()) plans.delete(id) }
  return {
    put(plan) {
      sweep()
      // Oldest first when full; a dropped plan only means "preview again".
      while (plans.size >= max) plans.delete(plans.keys().next().value)
      const id = randomBytes(16).toString('hex')
      const stored = Object.freeze({ ...plan, id, expiresAt: now() + ttlMs })
      plans.set(id, stored)
      return stored
    },
    // Single use: the plan is removed whether or not it is still valid. Null when unknown, used or expired.
    take(id) {
      if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null
      const plan = plans.get(id)
      plans.delete(id)
      if (!plan || plan.expiresAt <= now()) return null
      return plan
    },
    get size() { sweep(); return plans.size },
  }
}
