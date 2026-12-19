import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createLocalGatewayStore, DEFAULT_CREDENTIAL_DAYS } from './store.mjs'

describe('Local gateway grant lookup', () => {
  it('looks up only unrevoked, unexpired credentials of the profile revision, independent of sessions and generation', async () => {
    const token = 'fixture-token'
    const revision = 'fixture-revision'
    const tokenDigest = createHash('sha256').update(token).digest('hex')
    const query = vi.fn(async (sql: string, values: string[]) => {
      expect(sql.trim().replace(/\s+/g, ' ')).toBe(
        'SELECT grant_id, account_id FROM ok_console.local_gateway_credentials ' +
        'WHERE token_digest = $1 AND revision = $2 AND revoked_at IS NULL ' +
        'AND (expires_at IS NULL OR expires_at > clock_timestamp())',
      )
      expect(values).toEqual([tokenDigest, revision])
      return { rows: [] }
    })
    const store = createLocalGatewayStore({ query }, { revision })
    await store.find(token)
    expect(query).toHaveBeenCalledOnce()
  })

  it('defaults to a 30-day lifetime and rejects invalid lifetimes', () => {
    expect(DEFAULT_CREDENTIAL_DAYS).toBe(30)
    for (const lifetimeDays of [0, 1.5, 3651]) expect(() => createLocalGatewayStore({ query: vi.fn() }, { revision: 'r' }, { lifetimeDays })).toThrow()
  })
})
