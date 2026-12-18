import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createLocalGatewayStore } from './store.mjs'

describe('Local gateway grant lookup', () => {
  it('binds the activation generation in the lookup query', async () => {
    const token = 'fixture-token'
    const revision = 'fixture-revision'
    const generation = '11111111-1111-4111-8111-111111111111'
    const tokenDigest = createHash('sha256').update(token).digest('hex')
    const query = vi.fn(async (sql: string, values: string[]) => {
      expect(sql.trim().replace(/\s+/g, ' ')).toBe(
        'SELECT session_digest, grant_id FROM ok_console.local_gateway_tokens ' +
        'WHERE token_digest = $1 AND revision = $2 AND gateway_generation = $3 AND expires_at > clock_timestamp()',
      )
      expect(values).toEqual([tokenDigest, revision, generation])
      return { rows: [] }
    })
    const store = createLocalGatewayStore({ query }, { revision })
    await store.find(token, generation)
    expect(query).toHaveBeenCalledOnce()
  })
})
