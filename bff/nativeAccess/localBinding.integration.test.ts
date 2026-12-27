// @vitest-environment node
// Migration 030 and the native store against real PostgreSQL: a Local Cluster credential has no enrollment (binding
// Local, route_id and enrollment_id NULL), is audited like every native credential and is withdrawn by its own rule
// (another UID pin, or no enabled Local profile), never by the enrollment rule, and never exempted.
import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createNativeStore } from './store.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip
const ENV = 'local'
const TENANT = 'platform'
const PIN = '71fe8042-381c-4640-8349-79057bd64067'
const OLD = '0f0f0f0f-0000-4000-8000-000000000001'
const ENROLLED = '0e0e0e0e-0000-4000-8000-000000000002'

suite('Local Cluster native credentials (030)', () => {
  const database = 'local_binding_' + randomBytes(6).toString('hex')
  const maintenance = new pg.Client({ connectionString })
  let pool: pg.Pool
  let store: ReturnType<typeof createNativeStore>
  const account = randomUUID()
  const migrations = new URL('../security/postgres/', import.meta.url)
  const applyAll = async () => {
    for (const file of (await readdir(migrations)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) {
      await pool.query(await readFile(new URL(file, migrations), 'utf8'))
    }
  }
  const grant = (overrides: Record<string, unknown> = {}) => {
    const grantId = randomUUID()
    return { grant_id: grantId, account_id: account, revision: 'a'.repeat(64), lifetime_seconds: 600, route_id: null, cluster_uid: PIN,
      enrollment_id: null, binding: 'Local', service_account: 'ok-dev-0123456789ab', service_account_uid: randomUUID(),
      anchor_name: `ok-dev-0123456789ab-cred-${grantId.replaceAll('-', '')}`, ...overrides }
  }
  const state = async (grantId: string) => (await pool.query('SELECT native_state, binding, route_id, enrollment_id FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [grantId])).rows[0]
  const operations = async (grantId: string) => (await pool.query('SELECT operation, enrollment_id FROM ok_console.local_gateway_audit WHERE grant_id = $1 ORDER BY recorded_at', [grantId])).rows
  const issued = async (overrides: Record<string, unknown> = {}) => {
    const row = grant(overrides)
    expect(await store.journal(row, randomUUID())).toEqual({ journaled: true })
    await store.anchored(row.grant_id, randomUUID())
    expect(await store.issue(row.grant_id, { requestId: randomUUID(), expiresAt: new Date(Date.now() + 600_000).toISOString(), authorized: async () => true })).toBe(true)
    return row
  }

  beforeAll(async () => {
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    pool = new pg.Pool({ connectionString: connectionString!.replace(/\/[^/?]+(\?|$)/, `/${database}$1`), max: 4 })
    await applyAll()
    await pool.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile) VALUES ($1, 'local-dev', 's', 'v', 'scrypt-v1')`, [account])
    store = createNativeStore(pool, { installationId: 'installation', environmentId: ENV, tenantId: TENANT })
  })
  afterAll(async () => {
    await pool?.end()
    await maintenance.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {})
    await maintenance.end()
  })

  it('re-applies the whole chain, 030 included, without change', async () => {
    await applyAll()
    const { rows: [column] } = await pool.query(`SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'ok_console' AND table_name = 'local_gateway_credentials' AND column_name = 'binding'`)
    expect(column).toEqual({ is_nullable: 'NO', column_default: "'Enrollment'::text" })
  })

  it('journals, issues and audits a Local credential with no enrollment', async () => {
    const row = await issued()
    expect(await state(row.grant_id)).toEqual({ native_state: 'Issued', binding: 'Local', route_id: null, enrollment_id: null })
    expect((await operations(row.grant_id)).map(item => item.operation)).toEqual(['native-journal', 'native-issue'])
    expect((await operations(row.grant_id)).every(item => item.enrollment_id === null)).toBe(true)
    // Revocation and its audit work exactly as for a registered cluster.
    expect(await store.revoke(account, { clusterUid: PIN, grantId: row.grant_id, requestId: randomUUID() })).toBe(1)
    expect((await state(row.grant_id)).native_state).toBe('RevokePending')
    expect(await store.settle(row.grant_id, 'Revoked', { requestId: randomUUID(), reason: 'reconcile' })).toBe(1)
    expect((await state(row.grant_id)).native_state).toBe('Revoked')
  })

  it.each([
    ['a Local credential naming a route', { route_id: 'local' }],
    ['a Local credential naming an enrollment', { enrollment_id: randomUUID() }],
    ['an enrollment credential without its enrollment', { binding: 'Enrollment', route_id: 'dev-pull' }],
    ['an unknown binding', { binding: 'Other' }],
  ])('refuses %s', async (_name, overrides) => {
    await expect(store.journal(grant(overrides), randomUUID())).rejects.toMatchObject({ code: '23514' })
  })

  it('never moves a credential between the two lifecycles', async () => {
    const row = await issued()
    await expect(pool.query(`UPDATE ok_console.local_gateway_credentials SET binding = 'Enrollment', route_id = 'x', enrollment_id = $2
      WHERE grant_id = $1`, [row.grant_id, randomUUID()])).rejects.toMatchObject({ code: '42501' })
  })

  it('keeps the enrollment on every gateway audit record', async () => {
    await expect(pool.query(`INSERT INTO ok_console.local_gateway_audit (request_id, grant_id, installation_id, environment_id, tenant_id, cluster_uid,
        enrollment_id, profile_revision, username, operation, outcome, http_status) VALUES ($1, $2, 'i', $3, $4, $5, NULL, 'r', 'operator', 'x', 'y', 200)`,
    [randomUUID(), randomUUID(), ENV, TENANT, PIN])).rejects.toMatchObject({ code: '23514' })
  })

  it('replays the whole chain on every start while Local credentials exist (017 no longer validates the old shape)', async () => {
    await issued()
    await applyAll()
    const { rows } = await pool.query(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN
      ('local_gateway_credentials_kind_shape', 'local_gateway_audit_enrollment_shape') ORDER BY conname`)
    expect(rows).toEqual([{ conname: 'local_gateway_audit_enrollment_shape', convalidated: true },
      { conname: 'local_gateway_credentials_kind_shape', convalidated: true }])
    // The trigger after the replay is 030's: binding stays immutable.
    const { rows: [row] } = await pool.query(`SELECT grant_id FROM ok_console.local_gateway_credentials WHERE binding = 'Local' LIMIT 1`)
    await expect(pool.query(`UPDATE ok_console.local_gateway_credentials SET binding = 'Enrollment', route_id = 'x', enrollment_id = $2 WHERE grant_id = $1`,
      [row.grant_id, randomUUID()])).rejects.toMatchObject({ code: '42501' })
  })

  it('withdraws Local credentials by their own rule and leaves enrollment credentials to theirs', async () => {
    const current = await issued()
    const previousCluster = await issued({ cluster_uid: OLD })
    const enrolled = await issued({ binding: 'Enrollment', route_id: 'dev-pull', enrollment_id: randomUUID(), cluster_uid: ENROLLED })
    // The enrollment rule never touches a Local credential, whatever enrollments exist.
    await store.retire({ enrollmentId: randomUUID(), clusterUid: PIN, requestId: randomUUID() })
    expect((await state(current.grant_id)).native_state).toBe('Issued')
    // Another pin (UID changed, or the hosting cluster replaced and re-pinned): only the other UID's credentials go.
    const liveLocal = async () => Number((await pool.query(`SELECT count(*) FROM ok_console.local_gateway_credentials
      WHERE binding = 'Local' AND native_state IN ('Starting', 'Issued')`)).rows[0].count)
    expect(await store.retireLocal({ keepClusterUid: PIN, requestId: randomUUID() })).toBe(1)
    expect((await state(previousCluster.grant_id)).native_state).toBe('RevokePending')
    expect((await operations(previousCluster.grant_id)).at(-1)?.operation).toBe('native-local-uid-changed')
    expect((await state(current.grant_id)).native_state).toBe('Issued')
    // No enabled Local profile (removed or disabled): every live Local credential goes; enrollment credentials stay.
    const remaining = await liveLocal()
    expect(remaining).toBeGreaterThanOrEqual(1)
    expect(await store.retireLocal({ keepClusterUid: null, requestId: randomUUID() })).toBe(remaining)
    expect(await liveLocal()).toBe(0)
    expect((await state(current.grant_id)).native_state).toBe('RevokePending')
    expect((await operations(current.grant_id)).at(-1)?.operation).toBe('native-local-profile-withdrawn')
    expect((await state(enrolled.grant_id)).native_state).toBe('Issued')
    // Withdrawn credentials stop counting toward the per-user limit and stay queued for their issuer's anchor deletion.
    expect((await store.pending(PIN)).map(row => row.grant_id)).toContain(current.grant_id)
    expect(await store.retireLocal({ keepClusterUid: null, requestId: randomUUID() })).toBe(0)
  })
})
