// @vitest-environment node

import { readdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

// Upgrade compatibility: okdev and the in-cluster init container re-apply every migration on each start. Re-applying
// the full chain must succeed on a populated database, including audit rows that only later migrations allow.
const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip

// psql in autocommit sends each top-level statement separately and commits it. Split the same way: semicolons outside
// comments, quoted strings and dollar-quoted bodies.
const topLevelStatements = (sql: string) => {
  const statements: string[] = []
  let start = 0
  for (let i = 0; i < sql.length; i++) {
    if (sql.startsWith('--', i)) i = sql.indexOf('\n', i) < 0 ? sql.length : sql.indexOf('\n', i)
    else if (sql[i] === "'") i = sql.indexOf("'", i + 1)
    else if (sql[i] === '$' && /^\$\w*\$/.test(sql.slice(i))) {
      const tag = /^\$\w*\$/.exec(sql.slice(i))![0]
      i = sql.indexOf(tag, i + tag.length) + tag.length - 1
    } else if (sql[i] === ';') {
      if (sql.slice(start, i).replace(/--.*$/gm, '').trim()) statements.push(sql.slice(start, i + 1))
      start = i + 1
    }
  }
  return statements
}

suite('PostgreSQL migrations are additive and re-applicable', () => {
  it('re-applies 001 onwards on a populated database without losing or rejecting rows', async () => {
    const directory = new URL('./postgres/', import.meta.url)
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    expect(files.at(-1)).toBe('036_native_access_identity_revocation.sql')
    const pool = new pg.Pool({ connectionString, max: 1, statement_timeout: 10000 })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const applyAll = async () => { for (const file of files) await client.query(await readFile(new URL(file, directory), 'utf8')) }
      await applyAll()
      const account = randomUUID()
      await client.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, $2, 's', 'v', 'scrypt-v1')`,
        [account, 'upgrade-' + account.slice(0, 8)])
      const actions = ['Created', 'PasswordChanged', 'PolicyChanged', 'MfaEnrolled']
      for (const action of actions) {
        await client.query('INSERT INTO ok_identity.audit (actor_id, target_id, action, correlation_id) VALUES ($1, $1, $2, $3)',
          [account, action, 'upgrade-test'])
      }
      await client.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), 'f'.repeat(64), account, 'c'.repeat(64)])
      // 024: one identity's records on one cluster share their ServiceAccount (namespaces and the all-namespaces scope).
      for (const [scope, namespace] of [['Namespace', 'demo'], ['Namespace', 'team-a'], ['All', null]]) {
        await client.query(`INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method, identity_id, scope, namespace,
            preset, service_account, state, created_by) VALUES ($1, 'dev', 'operators', 'cluster-native', 'Local', $2, $3, $4, 'Viewer', 'ok-dev-aaaaaaaaaaaa', 'Pending', 'x')`,
        [randomUUID(), account, scope, namespace])
      }
      const installation = randomUUID()
      const revision = randomUUID()
      await client.query(`INSERT INTO ok_console.okai_provider (installation, revision, key_id, ciphertext)
        VALUES ($1, $2, 'test-envelope', 'opaque')`, [installation, revision])
      await client.query(`INSERT INTO ok_console.okai_provider_audit (revision, installation, actor, action, provider, model)
        VALUES ($1, $2, $3, 'save', 'ollama', 'test-model')`, [revision, installation, account])
      // 033 (UAM-1): a directory entry, an active and a revoked Console access grant survive every replay unchanged.
      await client.query(`INSERT INTO ok_console.federated_users (id, environment_id, tenant_id, provider_id, subject_id, display_name)
        VALUES ($1, 'dev', 'operators', 'kc', 'sub-upgrade', 'Upgrade User')`, [randomUUID()])
      const [active, revoked] = [randomUUID(), randomUUID()]
      for (const [id, cluster] of [[active, 'cluster-a'], [revoked, 'cluster-b']]) {
        await client.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
            namespace_scope, namespaces, level, created_by) VALUES ($1, 'dev', 'operators', 'OIDC', 'kc', 'sub-upgrade', $2, 'All', '{}', 'Viewer', $3)`,
        [id, cluster, account])
      }
      await client.query(`UPDATE ok_console.console_access_grants SET state = 'Revoked', revoked_by = $2, revoked_at = now() WHERE id = $1`, [revoked, account])
      // 034 (UAM-1 M2): an all-clusters grant, a See-all-clusters option and its audit survive every replay unchanged.
      const everywhere = randomUUID()
      await client.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
          namespace_scope, namespaces, level, created_by) VALUES ($1, 'dev', 'operators', 'OIDC', 'kc', 'sub-upgrade', '*', 'Selected', '{team-a}', 'Viewer', $2)`,
      [everywhere, account])
      // 035 (UAM-1 M6): a recorded move survives every replay too.
      await client.query(`INSERT INTO ok_console.console_access_options (environment_id, tenant_id, method, provider_id, subject_id, see_all_clusters, updated_by,
          moved_at, moved_by) VALUES ('dev', 'operators', 'OIDC', 'kc', 'sub-upgrade', true, $1, '2026-12-30T05:00:00Z', $1)`, [account])
      await client.query(`INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method, provider_id, subject_id)
        VALUES ('dev', 'operators', $1, 'Moved', 'OIDC', 'kc', 'sub-upgrade')`, [account])
      await client.query(`INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method, provider_id, subject_id)
        VALUES ('dev', 'operators', $1, 'SeeAllClustersOn', 'OIDC', 'kc', 'sub-upgrade')`, [account])
      // Second and third application, as on every okdev restart: 022's IF NOT EXISTS objects stay replaced by 024's.
      await applyAll()
      await applyAll()
      const { rows: providers } = await client.query(`SELECT revision, key_id, ciphertext, actor, action, provider, model
        FROM ok_console.okai_provider JOIN ok_console.okai_provider_audit USING (installation, revision)
        WHERE installation = $1`, [installation])
      expect(providers).toEqual([{ revision, key_id: 'test-envelope', ciphertext: 'opaque', actor: account,
        action: 'save', provider: 'ollama', model: 'test-model' }])
      const { rows: indexes } = await client.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'ok_console'
        AND indexname IN ('access_assignments_live_idx', 'access_assignments_service_account_idx') ORDER BY indexname`)
      expect(indexes.map(row => [row.indexname, /UNIQUE/.test(row.indexdef), /COALESCE/.test(row.indexdef)])).toEqual([
        ['access_assignments_live_idx', true, true], ['access_assignments_service_account_idx', false, false]])
      const { rows: grants } = await client.query(`SELECT id, state FROM ok_console.console_access_grants WHERE subject_id = 'sub-upgrade' ORDER BY cluster_id`)
      expect(grants).toEqual([{ id: everywhere, state: 'Active' }, { id: active, state: 'Active' }, { id: revoked, state: 'Revoked' }])
      const { rows: options } = await client.query(`SELECT see_all_clusters, moved_at FROM ok_console.console_access_options WHERE subject_id = 'sub-upgrade'`)
      expect(options).toEqual([{ see_all_clusters: true, moved_at: new Date('2026-12-30T05:00:00Z') }])
      const { rows: [moves] } = await client.query(`SELECT count(*)::int AS count FROM ok_console.console_access_audit WHERE action = 'Moved'`)
      expect(moves.count).toBe(1)
      const { rows: [optionAudit] } = await client.query(`SELECT count(*)::int AS count FROM ok_console.console_access_audit WHERE action = 'SeeAllClustersOn'`)
      expect(optionAudit.count).toBe(1)
      await client.query('SAVEPOINT malformed')
      await expect(client.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
          namespace_scope, namespaces, level, created_by) VALUES ($1, 'dev', 'operators', 'OIDC', 'kc', 'sub-x', '*x', 'All', '{}', 'Viewer', 'x')`, [randomUUID()]))
        .rejects.toThrow(/console_access_grants_cluster/)
      await client.query('ROLLBACK TO SAVEPOINT malformed')
      await expect(client.query(`INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method, provider_id, subject_id, cluster_id)
        VALUES ('dev', 'operators', 'x', 'SeeAllClustersOff', 'OIDC', 'kc', 'sub-x', 'cluster-a')`)).rejects.toThrow(/console_access_audit_record/)
      await client.query('ROLLBACK TO SAVEPOINT malformed')
      const { rows: [entry] } = await client.query(`SELECT count(*)::int AS count FROM ok_console.federated_users WHERE subject_id = 'sub-upgrade'`)
      expect(entry.count).toBe(1)
      const { rows: [assigned] } = await client.query(`SELECT count(*)::int AS count FROM ok_console.access_assignments WHERE identity_id = $1`, [account])
      expect(assigned.count).toBe(3)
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

  // RC.49 increment 5: an interrupted 020 (psql autocommit, lock timeout) must leave no partial change on an RC.48-shaped
  // database, and a replay must complete it with the same preserved rows and exactly the seven guard column grants.
  it('applies 020 atomically: an interrupted run changes nothing and a replay completes it', async () => {
    const directory = new URL('./postgres/', import.meta.url)
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    const sql = async (file: string) => readFile(new URL(file, directory), 'utf8')
    for (const file of files.filter(name => /^01[89]_|^020_|^023_|^024_|^025_/.test(name))) expect(topLevelStatements(await sql(file)), file).toHaveLength(1)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const database = `ok_migration_020_${suffix}`
    const writer = `ok_enrollment_writer_${suffix}`
    const maintenance = new pg.Pool({ connectionString, max: 1 })
    const isolated = new URL(connectionString!)
    isolated.pathname = '/' + database
    await maintenance.query(`CREATE DATABASE ${database}`)
    await maintenance.query(`CREATE ROLE ${writer} NOLOGIN NOSUPERUSER`)
    const pool = new pg.Pool({ connectionString: isolated.toString(), max: 2, statement_timeout: 10000 })
    const applier = await pool.connect()
    const locker = await pool.connect()
    try {
      for (const file of files.filter(name => name < '020_')) await applier.query(await sql(file))
      await applier.query(`ALTER TABLE ok_console.cluster_enrollments OWNER TO ${writer}`)
      const account = randomUUID()
      await applier.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, $2, 's', 'v', 'scrypt-v1')`,
        [account, 'migration-' + suffix])
      for (const [digest, revoked] of [['a', false], ['b', true]] as const) {
        await applier.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision, revoked_at, revoke_reason)
          VALUES ($1, $2, $3, $4, $5, $6)`, [randomUUID(), digest.repeat(64), account, digest.repeat(64), revoked ? new Date() : null, revoked ? 'Revoked' : null])
      }
      const rows = async () => (await applier.query(`SELECT to_jsonb(c) - 'environment_id' - 'tenant_id' AS row
        FROM ok_console.local_gateway_credentials c ORDER BY grant_id`)).rows
      const before = await rows()
      const state = async () => (await applier.query(`SELECT
          (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'ok_console'
            AND table_name = 'local_gateway_credentials' AND column_name IN ('environment_id', 'tenant_id')) AS columns,
          (SELECT array_agg(tgname::text ORDER BY tgname) FROM pg_trigger WHERE tgname IN ('credential_identity_immutable', 'enrollment_cluster_guard')) AS triggers,
          to_regprocedure('ok_console.credential_identity_immutable()') IS NOT NULL AS identity_function,
          (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute WHERE attrelid = 'ok_console.local_gateway_credentials'::regclass
            AND attnum > 0 AND NOT attisdropped AND has_column_privilege($1, attrelid, attname, 'SELECT')) AS writer_columns,
          has_table_privilege($1, 'ok_console.local_gateway_credentials', 'SELECT') AS writer_table`, [writer])).rows[0]
      const untouched = await state()
      expect(untouched).toEqual({ columns: 0, triggers: null, identity_function: false, writer_columns: null, writer_table: false })

      // Interrupt: the enrollment trigger cannot get its lock, so the run fails after the credential changes started.
      await locker.query('BEGIN; LOCK TABLE ok_console.cluster_enrollments IN ACCESS EXCLUSIVE MODE')
      await applier.query(`SET lock_timeout = '300ms'`)
      const interrupted = async () => { for (const statement of topLevelStatements(await sql('020_native_credential_scope.sql'))) await applier.query(statement) }
      await expect(interrupted()).rejects.toThrow(/lock timeout/)
      await locker.query('ROLLBACK')
      await applier.query('RESET lock_timeout')
      expect(await state()).toEqual(untouched)
      expect(await rows()).toEqual(before)

      // Replay, twice as on every restart: complete, idempotent and data-preserving.
      await interrupted()
      await interrupted()
      expect(await state()).toEqual({ columns: 2, triggers: ['credential_identity_immutable', 'enrollment_cluster_guard'], identity_function: true,
        writer_columns: ['cluster_uid', 'environment_id', 'expires_at', 'kind', 'revocation_confirmed_at', 'route_id', 'tenant_id'], writer_table: false })
      expect(await rows()).toEqual(before)
      expect(before.map(({ row }) => row.revoke_reason)).toContain('Revoked')
    } finally {
      try { await locker.query('ROLLBACK').catch(() => undefined) } finally {
        locker.release()
        applier.release()
        await pool.end()
        await maintenance.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
        await maintenance.query(`DROP ROLE IF EXISTS ${writer}`)
        await maintenance.end()
      }
    }
  }, 30000)
})
