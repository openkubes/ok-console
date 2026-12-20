// @vitest-environment node

import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createLocalGatewayStore } from './store.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip
const MIGRATIONS = ['001_console_sessions', '002_oidc_transactions', '003_local_access_throttle', '004_local_access_audit',
  '005_local_identity', '006_cluster_enrollments', '007_enrollment_authentication_method', '008_outbound_enrollment',
  '009_enrollment_lifecycle', '010_pull_to_outbound', '011_local_gateway', '012_local_user_management', '013_local_gateway_credentials', '014_credential_lifetime_policy', '015_credential_inventory']

suite('PostgreSQL Local gateway credentials (OK-261)', () => {
  it('issues 30-day credentials independent of sessions, replaces, revokes and expires them', async () => {
    const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 5000 })
    try {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        for (const migration of MIGRATIONS) {
          await client.query(await readFile(new URL(`../security/postgres/${migration}.sql`, import.meta.url), 'utf8'))
        }
        const accountId = randomUUID()
        const profile = { revision: 'a'.repeat(64), installationId: 'lab', environmentId: 'lab', tenantId: 'lab-tenant',
          clusterUid: randomUUID(), enrollmentId: randomUUID(), routeId: 'ok261-target', username: 'ok-local:' + accountId }
        await client.query('UPDATE ok_identity.state SET initialized = true')
        await client.query('UPDATE ok_console.local_credential_policy SET lifetime_days = 30')
        await client.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, 'operator', 's', 'v', 'scrypt-v1')`, [accountId])
        await client.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
            environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at)
          VALUES ($1, $2, $3, 'seed', $4, $5, now() + interval '10 minutes', 'Outbound', $6, 'fixture-certificate', now())`,
        [profile.routeId, profile.enrollmentId, accountId, profile.environmentId, profile.tenantId, profile.clusterUid])
        const session = async () => {
          const digest = randomBytes(32).toString('base64url')
          await client.query(`INSERT INTO ok_console.sessions (session_digest, session_family_digest, csrf_digest, context_envelope,
              key_id, authentication_method, authorization_revision, deployment_epoch, idle_lifetime_ms,
              issued_at, idle_expires_at, absolute_expires_at)
            VALUES ($1, $1, $1, 'fixture', 'fixture', 'Local', 'local-rev', 'epoch', 60000,
              now(), now() + interval '5 minutes', now() + interval '15 minutes')`, [digest])
          return { sessionId: 'sha256:' + digest, deploymentEpoch: 'epoch', authorizationRevision: 'local-rev', subject: { subjectId: accountId } }
        }
        // Run as a runtime role with the documented least privilege: INSERT only on the audit table.
        const runtimeRole = 'ok261_runtime_' + randomBytes(6).toString('hex')
        await client.query(`CREATE ROLE ${runtimeRole} NOLOGIN;
          GRANT USAGE ON SCHEMA ok_console, ok_identity TO ${runtimeRole};
          GRANT SELECT ON ok_console.sessions, ok_console.cluster_enrollments, ok_console.local_credential_policy,
            ok_identity.accounts, ok_identity.state TO ${runtimeRole};
          GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_credentials TO ${runtimeRole};
          GRANT INSERT ON ok_console.local_gateway_audit TO ${runtimeRole};
          GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO ${runtimeRole}`)
        const asRuntime = { query: async (text: string, values?: unknown[]) => {
          await client.query(`SET ROLE ${runtimeRole}`)
          const result = await client.query(text, values)
          await client.query('RESET ROLE')
          return result
        } }
        const store = createLocalGatewayStore(asRuntime, profile)

        const firstSession = await session()
        const first = (await store.issue(firstSession, randomUUID()))!.token
        expect(first).toMatch(/^okg_v1_/)
        await expect(store.find(first)).resolves.toMatchObject({ account_id: accountId })
        const { rows: [lifetime] } = await client.query('SELECT expires_at - issued_at AS lifetime FROM ok_console.local_gateway_credentials')
        expect(lifetime.lifetime).toMatchObject({ days: 30 })

        // Logout and session cleanup no longer affect the credential; a revoked session cannot issue a new one.
        await client.query(`UPDATE ok_console.sessions SET revoked_at = now(), revoke_reason = 'LOGOUT' WHERE session_digest = $1`, [firstSession.sessionId.slice(7)])
        await expect(store.issue(firstSession, randomUUID())).resolves.toBeNull()
        await client.query('DELETE FROM ok_console.sessions')
        await expect(store.find(first)).resolves.toMatchObject({ account_id: accountId })

        // A new download replaces the previous credential.
        const second = (await store.issue(await session(), randomUUID()))!.token
        await expect(store.find(first)).resolves.toBeUndefined()
        await expect(store.find(second!)).resolves.toMatchObject({ account_id: accountId })

        await expect(store.accountEnabled(accountId)).resolves.toBe(true)
        await client.query('UPDATE ok_identity.accounts SET enabled = false')
        await expect(store.accountEnabled(accountId)).resolves.toBe(false)
        await client.query('UPDATE ok_identity.accounts SET enabled = true')

        await expect(store.revoke(accountId, randomUUID())).resolves.toBe(1)
        await expect(store.find(second!)).resolves.toBeUndefined()
        const { rows: reasons } = await client.query('SELECT revoke_reason FROM ok_console.local_gateway_credentials ORDER BY issued_at')
        expect(reasons.map(row => row.revoke_reason)).toEqual(['Replaced', 'Revoked'])
        const { rows: audit } = await client.query('SELECT operation, outcome FROM ok_console.local_gateway_audit ORDER BY recorded_at')
        expect(audit).toEqual([{ operation: 'issue', outcome: 'issued' }, { operation: 'issue', outcome: 'issued' }, { operation: 'revoke', outcome: 'revoked' }])

        // Expiry is enforced; a NULL expiry (reserved for a future "Never expires" policy) is accepted until revoked.
        const third = (await store.issue(await session(), randomUUID()))!.token
        await client.query(`UPDATE ok_console.local_gateway_credentials SET issued_at = clock_timestamp() - interval '31 days', expires_at = clock_timestamp() - interval '1 day' WHERE revoked_at IS NULL`)
        await expect(store.find(third!)).resolves.toBeUndefined()
        await client.query('UPDATE ok_console.local_gateway_credentials SET expires_at = NULL WHERE revoked_at IS NULL')
        await expect(store.find(third!)).resolves.toMatchObject({ account_id: accountId })

        // The installation policy applies to new credentials only: Never expires, then a finite lifetime.
        await client.query('UPDATE ok_console.local_credential_policy SET lifetime_days = NULL')
        const forever = await store.issue(await session(), randomUUID())
        expect(forever!.expiresAt).toBeNull()
        await expect(store.find(forever!.token)).resolves.toMatchObject({ account_id: accountId })
        await client.query('UPDATE ok_console.local_credential_policy SET lifetime_days = 7')
        const week = await store.issue(await session(), randomUUID())
        const { rows: lifetimes } = await client.query(`SELECT expires_at - issued_at AS lifetime, revoked_at IS NULL AS active
          FROM ok_console.local_gateway_credentials ORDER BY issued_at DESC LIMIT 2`)
        expect(lifetimes[0]).toMatchObject({ lifetime: { days: 7 }, active: true })
        expect(lifetimes[1]).toMatchObject({ lifetime: null, active: false })
        await expect(store.revoke(accountId, randomUUID())).resolves.toBe(1)
        await expect(store.find(week!.token)).resolves.toBeUndefined()

        // OK-214 S1: revoking one credential leaves a sibling valid, only the owner's grant can be revoked, and the
        // inventory carries metadata only.
        const kept = (await store.issue(await session(), randomUUID()))!.token
        const sibling = randomUUID()
        await client.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision, expires_at)
          VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 day')`, [sibling, 'e'.repeat(64), accountId, profile.revision])
        await expect(store.revokeGrant(randomUUID(), sibling, randomUUID())).resolves.toBe(0)
        await expect(store.revokeGrant(accountId, sibling, randomUUID())).resolves.toBe(1)
        await expect(store.revokeGrant(accountId, sibling, randomUUID())).resolves.toBe(0)
        await expect(store.find(kept)).resolves.toMatchObject({ account_id: accountId })
        const inventory = await store.list(accountId)
        expect(inventory.filter(item => item.state === 'Active')).toHaveLength(1)
        expect(inventory.find(item => item.grantId === sibling)).toMatchObject({ state: 'Revoked' })
        expect(JSON.stringify(inventory)).not.toMatch(/okg_v1_|eeeeeeee|digest/)
        await expect(store.list(randomUUID())).resolves.toEqual([])
        const { rows: [single] } = await client.query(`SELECT operation, outcome, grant_id FROM ok_console.local_gateway_audit
          WHERE operation = 'revoke-one'`)
        expect(single).toEqual({ operation: 'revoke-one', outcome: 'revoked', grant_id: sibling })
      } finally {
        try { await client.query('ROLLBACK') } finally { client.release() }
      }
    } finally { await pool.end() }
  }, 15000)
})
