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
  '009_enrollment_lifecycle', '010_pull_to_outbound', '011_local_gateway', '012_local_user_management', '013_local_gateway_credentials', '014_credential_lifetime_policy', '015_credential_inventory', '016_multiple_credentials', '017_native_access', '021_local_mfa']

suite('PostgreSQL Local gateway credentials (OK-261)', () => {
  it('issues 30-day credentials independent of sessions, keeps earlier ones (OK-262), revokes and expires them', async () => {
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

        // OK-262: a new download keeps the previous credential valid.
        const second = (await store.issue(await session(), randomUUID()))!.token
        await expect(store.find(first)).resolves.toMatchObject({ account_id: accountId })
        await expect(store.find(second!)).resolves.toMatchObject({ account_id: accountId })

        await expect(store.accountEnabled(accountId)).resolves.toBe(true)
        await client.query('UPDATE ok_identity.accounts SET enabled = false')
        await expect(store.accountEnabled(accountId)).resolves.toBe(false)
        await client.query('UPDATE ok_identity.accounts SET enabled = true')

        // Revoke all ends every active credential of the account.
        await expect(store.revoke(accountId, randomUUID())).resolves.toBe(2)
        await expect(store.find(first)).resolves.toBeUndefined()
        await expect(store.find(second!)).resolves.toBeUndefined()
        const { rows: reasons } = await client.query('SELECT revoke_reason FROM ok_console.local_gateway_credentials ORDER BY issued_at')
        expect(reasons.map(row => row.revoke_reason)).toEqual(['Revoked', 'Revoked'])
        const { rows: audit } = await client.query('SELECT operation, outcome FROM ok_console.local_gateway_audit ORDER BY recorded_at')
        expect(audit).toEqual([{ operation: 'issue', outcome: 'issued' }, { operation: 'issue', outcome: 'issued' },
          { operation: 'revoke', outcome: 'revoked' }, { operation: 'revoke', outcome: 'revoked' }])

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
        expect(lifetimes[1]).toMatchObject({ lifetime: null, active: true })
        // The non-expiring credential from before stays active next to the new one until revoked.
        await expect(store.revoke(accountId, randomUUID())).resolves.toBe(3)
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

        // Revoke-all covers every access-profile revision of the account, so restoring an earlier profile cannot
        // revive a credential; another account's credential is untouched. Each audit row keeps its own revision.
        const later = createLocalGatewayStore(asRuntime, { ...profile, revision: 'b'.repeat(64) })
        const otherAccount = randomUUID()
        await client.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, 'other', 's', 'v', 'scrypt-v1')`, [otherAccount])
        const foreign = randomUUID()
        await client.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision, expires_at)
          VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 day')`, [foreign, 'f'.repeat(64), otherAccount, profile.revision])
        const current = (await later.issue(await session(), randomUUID()))!.token
        const mixed = await later.revoke(accountId, randomUUID())
        expect(mixed).toBe(2)
        await expect(store.find(kept)).resolves.toBeUndefined()
        await expect(later.find(current)).resolves.toBeUndefined()
        const { rows: [untouched] } = await client.query('SELECT revoked_at FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [foreign])
        expect(untouched.revoked_at).toBeNull()
        const { rows: revisions } = await client.query(`SELECT profile_revision FROM ok_console.local_gateway_audit
          WHERE operation = 'revoke' AND outcome = 'revoked' ORDER BY profile_revision DESC LIMIT 2`)
        expect(revisions.map(row => row.profile_revision[0]).sort()).toEqual(['a', 'b'])

        // With durable audit required, a non-durable writer changes nothing and fails (a storage failure, not 0 rows).
        const durable = createLocalGatewayStore(asRuntime, profile, { requireDurableAudit: true })
        const pending = (await store.issue(await session(), randomUUID()))!.token
        await client.query('SET LOCAL synchronous_commit = off')
        await expect(durable.revoke(accountId, randomUUID())).rejects.toThrow('durable gateway audit')
        const [pendingGrant] = (await store.list(accountId)).filter(item => item.state === 'Active')
        await expect(durable.revokeGrant(accountId, pendingGrant.grantId, randomUUID())).rejects.toThrow('durable gateway audit')
        await expect(store.find(pending)).resolves.toMatchObject({ account_id: accountId })
        await client.query('SET LOCAL synchronous_commit = on')
        await expect(durable.revoke(accountId, randomUUID())).resolves.toBe(1)
        await expect(store.find(pending)).resolves.toBeUndefined()
      } finally {
        try { await client.query('ROLLBACK') } finally { client.release() }
      }
    } finally { await pool.end() }
  }, 15000)

  it('keeps several labelled credentials, enforces the cap under concurrent downloads and records last use (OK-262)', async () => {
    // Real concurrency needs committed rows, so this test owns a temporary database and drops it afterwards: nothing is
    // left in the shared test database for other suites.
    const database = 'ok262_' + randomBytes(6).toString('hex')
    const maintenance = new pg.Client({ connectionString })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(connectionString!)
    isolated.pathname = '/' + database
    const pool = new pg.Pool({ connectionString: isolated.toString(), max: 6, connectionTimeoutMillis: 3000, statement_timeout: 5000 })
    // An idle client closing during teardown must not surface as an unhandled error.
    pool.on('error', () => {})
    const accountId = randomUUID()
    const profile = { revision: 'd'.repeat(64), installationId: 'lab', environmentId: 'lab', tenantId: 'lab-tenant',
      clusterUid: randomUUID(), enrollmentId: randomUUID(), routeId: 'ok262-target-' + accountId.slice(0, 8), username: 'ok-local:' + accountId }
    try {
      for (const migration of MIGRATIONS) await pool.query(await readFile(new URL(`../security/postgres/${migration}.sql`, import.meta.url), 'utf8'))
      await pool.query('UPDATE ok_identity.state SET initialized = true')
      await pool.query('UPDATE ok_console.local_credential_policy SET lifetime_days = 30, max_active_credentials = 2')
      await pool.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, $2, 's', 'v', 'scrypt-v1')`,
        [accountId, 'ok262-' + accountId.slice(0, 8)])
      await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
          environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at)
        VALUES ($1, $2, $3, 'seed', $4, $5, now() + interval '10 minutes', 'Outbound', $6, 'fixture-certificate', now())`,
      [profile.routeId, profile.enrollmentId, accountId, profile.environmentId, profile.tenantId, profile.clusterUid])
      const session = async () => {
        const digest = randomBytes(32).toString('base64url')
        await pool.query(`INSERT INTO ok_console.sessions (session_digest, session_family_digest, csrf_digest, context_envelope,
            key_id, authentication_method, authorization_revision, deployment_epoch, idle_lifetime_ms,
            issued_at, idle_expires_at, absolute_expires_at)
          VALUES ($1, $1, $1, 'fixture', 'fixture', 'Local', 'local-rev', 'epoch', 60000,
            now(), now() + interval '5 minutes', now() + interval '15 minutes')`, [digest])
        return { sessionId: 'sha256:' + digest, deploymentEpoch: 'epoch', authorizationRevision: 'local-rev', subject: { subjectId: accountId } }
      }
      const store = createLocalGatewayStore(pool, profile)
      const context = await session()

      // Four concurrent downloads against a cap of two: exactly two credentials are issued.
      const results = await Promise.all(['laptop', 'ci-runner', 'tablet', 'desk'].map(label => store.issue(context, randomUUID(), { label })))
      const issued = results.filter(result => result && 'token' in result)
      expect(issued).toHaveLength(2)
      expect(results.filter(result => result && 'capped' in result)).toEqual([{ capped: true, limit: 2 }, { capped: true, limit: 2 }])
      const inventory = await store.list(accountId)
      expect(inventory.filter(item => item.state === 'Active').map(item => item.label).sort()).toHaveLength(2)
      await expect(store.issue(context, randomUUID(), { label: '-invalid' })).rejects.toThrow('Invalid credential label.')

      // Revoking one frees a slot; the sibling keeps working.
      const [kept, dropped] = inventory
      await expect(store.revokeGrant(accountId, dropped.grantId, randomUUID())).resolves.toBe(1)
      const third = await store.issue(context, randomUUID())
      expect(third && 'token' in third).toBe(true)
      const found = await Promise.all(issued.map(result => store.find((result as { token: string }).token)))
      expect(found.map(row => row?.grant_id ?? null).sort()).toEqual([kept.grantId, null].sort())
      await expect(store.list(accountId).then(items => items.find(item => item.grantId === kept.grantId)?.state)).resolves.toBe('Active')

      // Expired credentials do not count towards the cap.
      await pool.query(`UPDATE ok_console.local_gateway_credentials SET issued_at = clock_timestamp() - interval '2 days',
        expires_at = clock_timestamp() - interval '1 day' WHERE account_id = $1 AND revoked_at IS NULL`, [accountId])
      const afterExpiry = await Promise.all([store.issue(context, randomUUID()), store.issue(context, randomUUID())])
      expect(afterExpiry.every(result => result && 'token' in result)).toBe(true)

      // Last use is recorded at most once a minute and never needs the token.
      const [newest] = await store.list(accountId)
      await store.touch(newest.grantId)
      const first = (await store.list(accountId)).find(item => item.grantId === newest.grantId)!.lastUsedAt
      expect(first).toEqual(expect.any(String))
      await store.touch(newest.grantId)
      expect((await store.list(accountId)).find(item => item.grantId === newest.grantId)!.lastUsedAt).toBe(first)
    } finally {
      // pool.end() closes every client first, so no session of the temporary database is terminated by the drop.
      await pool.end()
      try { await maintenance.query(`DROP DATABASE IF EXISTS ${database}`) } finally { await maintenance.end() }
    }
  }, 20000)
})
