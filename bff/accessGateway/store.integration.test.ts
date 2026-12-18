// @vitest-environment node

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createLocalGatewayStore } from './store.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip

suite('PostgreSQL Local gateway grant lookup', () => {
  it('does not return a token from a previous activation', async () => {
    const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 5000 })
    try {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        for (const migration of ['001_console_sessions.sql', '011_local_gateway.sql']) {
          await client.query(await readFile(new URL(`../security/postgres/${migration}`, import.meta.url), 'utf8'))
        }
        const session = randomBytes(32).toString('base64url')
        const token = randomBytes(32).toString('base64url')
        const digest = createHash('sha256').update(token).digest('hex')
        const revision = 'a'.repeat(64)
        const grant = randomUUID()
        const generation = randomUUID()
        // Only the foreign key matters to find(); issuance and session validation are separate.
        await client.query(`
          INSERT INTO ok_console.sessions (session_digest, session_family_digest, csrf_digest, context_envelope,
            key_id, authentication_method, authorization_revision, deployment_epoch, idle_lifetime_ms,
            issued_at, idle_expires_at, absolute_expires_at)
          VALUES ($1, $1, $1, 'fixture', 'fixture', 'OIDC', 'fixture', 'fixture', 60000,
            now(), now() + interval '1 minute', now() + interval '1 minute')
        `, [session])
        await client.query(`
          INSERT INTO ok_console.local_gateway_tokens (session_digest, token_digest, grant_id, revision, gateway_generation, expires_at)
          VALUES ($1, $2, $3, $4, $5, now() + interval '1 minute')
        `, [session, digest, grant, revision, generation])
        const store = createLocalGatewayStore(client, { revision })
        await expect(store.find(token, generation)).resolves.toEqual({ session_digest: session, grant_id: grant })
        await expect(store.find(token, randomUUID())).resolves.toBeUndefined()
      } finally {
        try { await client.query('ROLLBACK') } finally { client.release() }
      }
    } finally { await pool.end() }
  }, 15000)
})
