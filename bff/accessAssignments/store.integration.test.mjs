// @vitest-environment node
// ADR-046 amendment (GitOps optional), I2a: migration 021 and the assignment store on real PostgreSQL under the okdev
// least-privilege runtime grants, in its own disposable database (created and dropped here).
import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AssignmentConflict, createAssignmentStore } from './store.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const ENV = 'dev'
const TENANT = 'operators'
const directory = new URL('../security/postgres/', import.meta.url)

suite('access assignments on PostgreSQL (022)', () => {
  let admin, runtime, store, foreign, maintenance
  const database = `access_assignments_${randomBytes(6).toString('hex')}`
  const actor = { actorId: 'admin-1', correlationId: 'corr', actorCurrent: async () => true }
  const record = (overrides = {}) => {
    const id = randomUUID()
    return { id, cluster_id: 'cluster-native', method: 'Local', identity_id: randomUUID(), namespace: 'demo', preset: 'Viewer',
      service_account: `ok-dev-${id.replaceAll('-', '').slice(0, 12)}`, ...overrides }
  }

  beforeAll(async () => {
    maintenance = new pg.Client({ connectionString: url })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(url)
    isolated.pathname = `/${database}`
    admin = new pg.Pool({ connectionString: isolated.toString(), max: 2 })
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    // Twice: every okdev start replays the whole chain.
    for (let pass = 0; pass < 2; pass++) for (const file of files) await admin.query(await readFile(new URL(file, directory), 'utf8'))
    // The okdev runtime grants for 021 (scripts/dev/okdev.sh) plus what the store reads and updates elsewhere.
    await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okassign_runtime') THEN CREATE ROLE okassign_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
      END $$;
      GRANT USAGE ON SCHEMA ok_console, ok_identity TO okassign_runtime;
      GRANT SELECT ON ok_identity.accounts, ok_identity.state TO okassign_runtime;
      GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_credentials TO okassign_runtime;
      GRANT SELECT, INSERT, UPDATE ON ok_console.access_assignments TO okassign_runtime;
      GRANT INSERT ON ok_console.access_assignment_audit TO okassign_runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okassign_runtime;`)
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'okassign_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 4 })
    store = createAssignmentStore(runtime, { environmentId: ENV, tenantId: TENANT })
    foreign = createAssignmentStore(runtime, { environmentId: ENV, tenantId: 'tenant-b' })
  }, 60000)
  beforeEach(async () => { await admin.query('TRUNCATE ok_console.access_assignments, ok_console.access_assignment_audit') })
  afterAll(async () => {
    await runtime?.end()
    await admin?.end()
    await maintenance?.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {})
    await maintenance?.end()
  })

  it('journals, applies and revokes with one audit row per change, inside the scope only', async () => {
    const input = record()
    const started = await store.start(input, actor)
    expect(started).toMatchObject({ state: 'Pending', owner: 'console', environment_id: ENV, tenant_id: TENANT, created_by: 'admin-1' })
    await expect(store.start({ ...record(), identity_id: input.identity_id }, actor)).rejects.toEqual(new AssignmentConflict('ALREADY_ASSIGNED'))
    const uid = randomUUID()
    const applied = await store.transition(input.id, { from: ['Pending'], to: 'Applied', serviceAccountUid: uid,
      targetStatus: { serviceAccount: 'Created', roleBinding: 'Created' }, actorId: 'admin-1', action: 'AssignmentApplied', correlationId: 'c2' })
    expect(applied).toMatchObject({ state: 'Applied', service_account_uid: uid, revision: '2' })
    expect((await store.applied()).map(row => row.id)).toEqual([input.id])

    // Another tenant's store sees and changes nothing.
    expect(await foreign.list()).toEqual([])
    expect(await foreign.get(input.id)).toBeUndefined()
    expect(await foreign.applied()).toEqual([])
    expect(await foreign.transition(input.id, { from: ['Applied'], to: 'Revoked', targetStatus: {}, actorId: 'x', action: 'AssignmentRevoked', correlationId: 'x' })).toBeUndefined()
    expect(await foreign.revocationFailed(input.id, { targetStatus: {}, actorId: 'x', correlationId: 'x' })).toBeUndefined()

    const revoked = await store.transition(input.id, { from: ['Pending', 'Applied', 'Failed'], to: 'Revoked', targetStatus: { roleBinding: 'Absent', serviceAccount: 'Absent' },
      actorId: 'admin-1', action: 'AssignmentRevoked', correlationId: 'c3' })
    expect(revoked.state).toBe('Revoked')
    expect(revoked.revoked_at).not.toBeNull()
    expect(await store.applied()).toEqual([])
    // A new record for the same identity and cluster is allowed once the previous one is Revoked.
    await store.start({ ...record(), identity_id: input.identity_id }, actor)
    const { rows } = await admin.query('SELECT action, state, owner, actor_id, tenant_id FROM ok_console.access_assignment_audit WHERE assignment_id = $1 ORDER BY event_id', [input.id])
    expect(rows).toEqual([
      { action: 'AssignmentStarted', state: 'Pending', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
      { action: 'AssignmentApplied', state: 'Applied', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
      { action: 'AssignmentRevoked', state: 'Revoked', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
    ])
  })

  it('writes nothing when the actor is no longer a current Super Admin', async () => {
    await expect(store.start(record(), { ...actor, actorCurrent: async () => false })).rejects.toEqual(new AssignmentConflict('ACTOR_CHANGED'))
    expect((await admin.query('SELECT count(*)::int AS n FROM ok_console.access_assignments')).rows[0].n).toBe(0)
    expect((await admin.query('SELECT count(*)::int AS n FROM ok_console.access_assignment_audit')).rows[0].n).toBe(0)
  })

  it('keeps identity, target and ownership immutable, Revoked final, records undeletable and the audit append-only', async () => {
    const input = record()
    await store.start(input, actor)
    for (const change of [`identity_id = 'other'`, `tenant_id = 'tenant-b'`, `namespace = 'kube-system'`, `owner = 'gitops'`, `cluster_id = 'cluster-x'`]) {
      await expect(runtime.query(`UPDATE ok_console.access_assignments SET ${change} WHERE id = $1`, [input.id])).rejects.toMatchObject({ code: expect.stringMatching(/42501|23514/) })
    }
    await expect(runtime.query('DELETE FROM ok_console.access_assignments WHERE id = $1', [input.id])).rejects.toMatchObject({ code: '42501' })
    for (const statement of ['SELECT * FROM ok_console.access_assignment_audit', 'DELETE FROM ok_console.access_assignment_audit', 'UPDATE ok_console.access_assignment_audit SET actor_id = $$x$$']) {
      await expect(runtime.query(statement)).rejects.toMatchObject({ code: '42501' })
    }
    await store.transition(input.id, { from: ['Pending'], to: 'Revoked', targetStatus: {}, actorId: 'a', action: 'AssignmentRevoked', correlationId: 'c' })
    await expect(runtime.query(`UPDATE ok_console.access_assignments SET state = 'Applied', revoked_at = NULL WHERE id = $1`, [input.id])).rejects.toMatchObject({ code: '42501' })
    // The schema itself refuses unknown presets, owners and malformed names.
    await expect(store.start(record({ preset: 'Admin' }), actor)).rejects.toMatchObject({ code: '23514' })
    await expect(store.start(record({ service_account: 'cluster-admin' }), actor)).rejects.toMatchObject({ code: '23514' })
    await expect(store.start(record({ namespace: 'Bad_NS' }), actor)).rejects.toMatchObject({ code: '23514' })
  })

  it('queues native kubeconfig credentials of the revoked ServiceAccount for anchor deletion', async () => {
    const input = record()
    await store.start(input, actor)
    const saUid = randomUUID()
    const clusterUid = randomUUID()
    await store.transition(input.id, { from: ['Pending'], to: 'Applied', serviceAccountUid: saUid, targetStatus: {}, actorId: 'a', action: 'AssignmentApplied', correlationId: 'c' })
    const grant = randomUUID()
    const other = randomUUID()
    for (const [grantId, sa] of [[grant, saUid], [other, randomUUID()]]) {
      await admin.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, expires_at, route_id, cluster_uid, enrollment_id,
          service_account, service_account_uid, anchor_name, anchor_uid, native_state, environment_id, tenant_id)
        VALUES ($1, 'native', $2, $3, clock_timestamp() + interval '1 hour', 'native-pull', $4, $5, $6, $7, $8, $9, 'Issued', $10, $11)`,
      [grantId, input.identity_id, 'a'.repeat(64), clusterUid, randomUUID(), input.service_account, sa, `${input.service_account}-cred-x${grantId.slice(0, 4)}`, randomUUID(), ENV, TENANT])
    }
    await store.transition(input.id, { from: ['Applied'], to: 'Revoked', targetStatus: {}, actorId: 'a', action: 'AssignmentRevoked', correlationId: 'c', clusterUid })
    const { rows } = await admin.query('SELECT grant_id, native_state FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1::uuid[])', [[grant, other]])
    expect(Object.fromEntries(rows.map(row => [row.grant_id, row.native_state]))).toEqual({ [grant]: 'RevokePending', [other]: 'Issued' })
    await admin.query('DELETE FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1::uuid[])', [[grant, other]])
  })
})
