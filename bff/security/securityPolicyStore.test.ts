// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createSecurityPolicyStore } from './securityPolicyStore.mjs'

const floor = (localTotp: 'required' | 'disabled', management = 'console') =>
  ({ management, localTotp, idleMinutes: 60, maximumMinutes: 480, revision: 'floor' })
const fakePool = () => {
  const calls: Array<{ sql: string, params: unknown[] }> = []
  return { calls, query: async (sql: string, params: unknown[]) => { calls.push({ sql, params }); return { rows: [] } } }
}

describe('starting Local TOTP policy', () => {
  it('a fresh installation starts Disabled; an initialized one keeps Required; an existing choice is never replaced', async () => {
    for (const [initialized, expected] of [[false, 'disabled'], [true, 'required']] as const) {
      const pool = fakePool()
      await createSecurityPolicyStore({ floor: floor('disabled'), pool, environmentId: 'env', tenantId: 't', deploymentEpoch: 'e' })
        .initialize({ initialized: async () => initialized })
      expect(pool.calls).toHaveLength(1)
      expect(pool.calls[0].sql).toMatch(/INSERT INTO ok_console\.security_settings .*ON CONFLICT \(installation\) DO NOTHING/s)
      expect(pool.calls[0].params[2]).toBe(expected)
    }
  })

  it('writes nothing when the deployment requires TOTP or manages the policy itself', async () => {
    for (const value of [floor('required'), floor('disabled', 'deployment')]) {
      const pool = fakePool()
      let asked = false
      await createSecurityPolicyStore({ floor: value, pool, environmentId: 'env', tenantId: 't', deploymentEpoch: 'e' })
        .initialize({ initialized: async () => { asked = true; return false } })
      expect(pool.calls).toHaveLength(0)
      expect(asked).toBe(false)
    }
  })
})
