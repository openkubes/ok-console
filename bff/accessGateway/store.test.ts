import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createLocalGatewayStore } from './store.mjs'

describe('Local gateway grant lookup', () => {
  it('rejects a grant from another activation generation', async () => {
    const token = 'fixture-token'
    const revision = 'fixture-revision'
    const generation = '11111111-1111-4111-8111-111111111111'
    const nextGeneration = '22222222-2222-4222-8222-222222222222'
    const row = { session_digest: 'fixture-session', grant_id: 'fixture-grant' }
    const tokenDigest = createHash('sha256').update(token).digest('hex')
    // At the pool boundary, model the generation predicate for a row with the
    // matching token, revision and expiry. Omitting the predicate exposes it.
    const query = vi.fn(async (sql: string, values: string[]) => {
      expect(values.slice(0, 2)).toEqual([tokenDigest, revision])
      const index = /\bgateway_generation\s*=\s*\$(\d+)\b/.exec(sql)?.[1]
      return { rows: !index || values[Number(index) - 1] === generation ? [row] : [] }
    })
    const store = createLocalGatewayStore({ query }, { revision })

    await expect(store.find(token, generation)).resolves.toEqual(row)
    await expect(store.find(token, nextGeneration)).resolves.toBeUndefined()
  })
})
