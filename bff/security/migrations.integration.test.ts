// @vitest-environment node

import { readdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

// Upgrade compatibility: okdev and the in-cluster init container re-apply every migration on each start. Re-applying
// the full chain must succeed on a populated database, including audit rows that only later migrations allow.
const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip

suite('PostgreSQL migrations are additive and re-applicable', () => {
  it('re-applies 001 onwards on a populated database without losing or rejecting rows', async () => {
    const directory = new URL('./postgres/', import.meta.url)
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    expect(files.at(-1)).toMatch(/^015_/)
    const pool = new pg.Pool({ connectionString, max: 1, statement_timeout: 10000 })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const applyAll = async () => { for (const file of files) await client.query(await readFile(new URL(file, directory), 'utf8')) }
      await applyAll()
      const account = randomUUID()
      await client.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, $2, 's', 'v', 'scrypt-v1')`,
        [account, 'upgrade-' + account.slice(0, 8)])
      const actions = ['Created', 'PolicyChanged', 'CredentialRevoked']
      for (const action of actions) {
        await client.query('INSERT INTO ok_identity.audit (actor_id, target_id, action, correlation_id, grant_id) VALUES ($1, $1, $2, $3, $4)',
          [account, action, 'upgrade-test', action === 'CredentialRevoked' ? randomUUID() : null])
      }
      await client.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), 'f'.repeat(64), account, 'c'.repeat(64)])
      // Second and third application, as on every okdev restart.
      await applyAll()
      await applyAll()
      const { rows } = await client.query('SELECT action FROM ok_identity.audit WHERE target_id = $1 ORDER BY event_id', [account])
      expect(rows.map(row => row.action)).toEqual(actions)
      const { rows: [credential] } = await client.query('SELECT count(*)::int AS count FROM ok_console.local_gateway_credentials WHERE account_id = $1', [account])
      expect(credential.count).toBe(1)
      // The validated final constraint still rejects unknown actions.
      await expect(client.query("INSERT INTO ok_identity.audit (actor_id, target_id, action, correlation_id) VALUES ($1, $1, 'Unknown', 'x')", [account]))
        .rejects.toThrow(/audit_action_check/)
    } finally {
      try { await client.query('ROLLBACK') } finally { client.release(); await pool.end() }
    }
  }, 30000)
})
