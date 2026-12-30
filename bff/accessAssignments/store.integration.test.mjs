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

suite('access assignments on PostgreSQL (022, 024)', () => {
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
      GRANT INSERT ON ok_console.access_assignment_revocation_audit TO okassign_runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okassign_runtime;`)
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'okassign_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 4 })
    store = createAssignmentStore(runtime, { environmentId: ENV, tenantId: TENANT })
    foreign = createAssignmentStore(runtime, { environmentId: ENV, tenantId: 'tenant-b' })
  }, 60000)
  beforeEach(async () => { await admin.query('TRUNCATE ok_console.access_assignments, ok_console.access_assignment_audit, ok_console.access_assignment_revocation_audit') })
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
    // One live record per (identity, cluster, scope): the same namespace again is refused (024).
    await expect(store.start({ ...record(), identity_id: input.identity_id, service_account: input.service_account }, actor)).rejects.toEqual(new AssignmentConflict('ALREADY_ASSIGNED'))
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
    // A new record for the same identity, cluster and namespace is allowed once the previous one is Revoked.
    await store.start({ ...record(), identity_id: input.identity_id, service_account: input.service_account }, actor)
    const { rows } = await admin.query('SELECT action, state, owner, actor_id, tenant_id FROM ok_console.access_assignment_audit WHERE assignment_id = $1 ORDER BY event_id', [input.id])
    expect(rows).toEqual([
      { action: 'AssignmentStarted', state: 'Pending', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
      { action: 'AssignmentApplied', state: 'Applied', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
      { action: 'AssignmentRevoked', state: 'Revoked', owner: 'console', actor_id: 'admin-1', tenant_id: TENANT },
    ])
  })

  it('024: namespace or all-namespaces scope, Viewer or Editor, one shared ServiceAccount per identity and cluster', async () => {
    const identity = randomUUID()
    const sa = 'ok-dev-aaaaaaaaaaaa'
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const rows = await store.start([
      { id: ids[0], cluster_id: 'cluster-native', method: 'Local', identity_id: identity, scope: 'Namespace', namespace: 'demo', preset: 'Editor',
        service_account: sa, binding_name: `${sa}-${ids[0].replaceAll('-', '').slice(0, 8)}` },
      { id: ids[1], cluster_id: 'cluster-native', method: 'Local', identity_id: identity, scope: 'Namespace', namespace: 'team-a', preset: 'Viewer',
        service_account: sa, binding_name: `${sa}-${ids[1].replaceAll('-', '').slice(0, 8)}` },
      { id: ids[2], cluster_id: 'cluster-native', method: 'Local', identity_id: identity, scope: 'All', namespace: null, preset: 'Viewer',
        service_account: sa, binding_name: `${sa}-${ids[2].replaceAll('-', '').slice(0, 8)}` },
    ], actor)
    expect(rows.map(row => [row.scope, row.namespace, row.preset, row.service_account])).toEqual([
      ['Namespace', 'demo', 'Editor', sa], ['Namespace', 'team-a', 'Viewer', sa], ['All', null, 'Viewer', sa]])
    expect((await store.live({ clusterId: 'cluster-native', method: 'Local', identityId: identity })).length).toBe(3)
    // A second all-namespaces record (or the same namespace) of the same identity is refused, all or nothing.
    await expect(store.start([{ ...record(), identity_id: identity, service_account: sa, namespace: 'other' },
      { ...record(), identity_id: identity, service_account: sa, scope: 'All', namespace: null }], actor)).rejects.toEqual(new AssignmentConflict('ALREADY_ASSIGNED'))
    expect((await store.live({ clusterId: 'cluster-native', method: 'Local', identityId: identity })).length).toBe(3)
    // The unique index is the final guard even without the store's check.
    await expect(admin.query(`INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method, identity_id, scope, namespace,
        preset, service_account, state, created_by) VALUES ($1, $2, $3, 'cluster-native', 'Local', $4, 'All', NULL, 'Editor', $5, 'Pending', 'x')`,
    [randomUUID(), ENV, TENANT, identity, sa])).rejects.toMatchObject({ code: '23505' })
    // A live ServiceAccount never belongs to two identities.
    await expect(store.start({ ...record(), service_account: sa }, actor)).rejects.toMatchObject({ code: '23505' })
    // Shape checks: All has no namespace, a namespace scope has one; binding names are pinned; levels are Viewer|Editor.
    await expect(store.start(record({ scope: 'All' }), actor)).rejects.toMatchObject({ code: '23514' })
    await expect(store.start(record({ namespace: null }), actor)).rejects.toMatchObject({ code: '23514' })
    await expect(store.start(record({ binding_name: 'cluster-admin' }), actor)).rejects.toMatchObject({ code: '23514' })
    await expect(store.start(record({ preset: 'ProjectAdmin' }), actor)).rejects.toMatchObject({ code: '23514' })
    // Scope, level and binding are immutable.
    for (const change of [`scope = 'Namespace', namespace = 'x'`, `preset = 'Editor'`, `binding_name = NULL`]) {
      await expect(runtime.query(`UPDATE ok_console.access_assignments SET ${change} WHERE id = $1`, [ids[2]])).rejects.toMatchObject({ code: expect.stringMatching(/42501|23514/) })
    }
    // The reconcile's per-namespace status: audited only when it changes, only for Applied records.
    expect(await store.reconciled(ids[2], { targetStatus: { namespaces: { demo: { binding: 'Applied' } } }, actorId: 'r', correlationId: 'c' })).toBeUndefined()
    await store.transition(ids[2], { from: ['Pending'], to: 'Applied', serviceAccountUid: randomUUID(), targetStatus: { namespaces: {} }, actorId: 'a', action: 'AssignmentApplied', correlationId: 'c' })
    const status = { namespaces: { demo: { binding: 'Applied' }, 'kube-system': { binding: 'Skipped', reason: 'protected' } } }
    expect(await store.reconciled(ids[2], { targetStatus: status, actorId: 'system:access-reconciler', correlationId: 'c1' })).toMatchObject({ target_status: status })
    expect(await store.reconciled(ids[2], { targetStatus: status, actorId: 'system:access-reconciler', correlationId: 'c2' })).toBeUndefined()
    const { rows: audit } = await admin.query('SELECT action, scope, namespace FROM ok_console.access_assignment_audit WHERE assignment_id = $1 ORDER BY event_id', [ids[2]])
    expect(audit).toEqual([{ action: 'AssignmentStarted', scope: 'All', namespace: null }, { action: 'AssignmentApplied', scope: 'All', namespace: null },
      { action: 'AssignmentReconciled', scope: 'All', namespace: null }])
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
    // A removal that keeps the shared ServiceAccount (other assignments remain) keeps its credentials.
    const sibling = { ...record(), identity_id: input.identity_id, service_account: input.service_account, namespace: 'team-a' }
    await store.start(sibling, actor)
    await store.transition(sibling.id, { from: ['Pending'], to: 'Revoked', targetStatus: {}, actorId: 'a', action: 'AssignmentRevoked', correlationId: 'c', clusterUid,
      serviceAccountDeleted: false })
    expect((await admin.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [grant])).rows[0].native_state).toBe('Issued')
    await store.transition(input.id, { from: ['Applied'], to: 'Revoked', targetStatus: {}, actorId: 'a', action: 'AssignmentRevoked', correlationId: 'c', clusterUid })
    const { rows } = await admin.query('SELECT grant_id, native_state FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1::uuid[])', [[grant, other]])
    expect(Object.fromEntries(rows.map(row => [row.grant_id, row.native_state]))).toEqual({ [grant]: 'RevokePending', [other]: 'Issued' })
    await admin.query('DELETE FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1::uuid[])', [[grant, other]])
  })

  // UAM-3a (036): subject binding, requested-pending-confirmed revocation, immutability.
  it('036: stores the subject of an OIDC record, finds it by subject, and keeps it immutable', async () => {
    const subject = { providerId: 'kc', issuer: 'https://idp.example.test/realms/ok', subjectId: 'sub-dana' }
    const input = record({ method: 'OIDC', identity_id: `oidc-user-${randomUUID()}`, subject })
    await store.start(input, actor)
    expect(await store.get(input.id)).toMatchObject({ provider_id: 'kc', issuer: subject.issuer, subject_id: 'sub-dana', revocation_requested_at: null })
    expect((await store.liveBySubject({ clusterId: 'cluster-native', ...subject })).map(row => row.id)).toEqual([input.id])
    expect(await store.liveBySubject({ clusterId: 'cluster-native', ...subject, issuer: 'https://other.example.test' })).toEqual([])
    expect(await foreign.liveBySubject({ clusterId: 'cluster-native', ...subject })).toEqual([])
    // A Local record never carries a subject, whatever the caller passes.
    const local = record({ subject })
    await store.start(local, actor)
    expect(await store.get(local.id)).toMatchObject({ provider_id: null, issuer: null, subject_id: null })
    for (const change of ["subject_id = 'sub-other'", "issuer = 'https://other.example.test'", "provider_id = 'other'"]) {
      await expect(admin.query(`UPDATE ok_console.access_assignments SET ${change} WHERE id = $1`, [input.id])).rejects.toThrow()
    }
  })

  it('B1: one live ServiceAccount per person; records without a subject are adopted once, then never change', async () => {
    const issuer = 'https://idp.example.test/realms/ok'
    const x = { providerId: 'kc', issuer, subjectId: 'sub-x' }
    const y = { providerId: 'kc', issuer, subjectId: 'sub-y' }
    const identity = 'alice'
    // As written by 1.3.0: no subject.
    const legacy = record({ method: 'OIDC', identity_id: identity, namespace: 'demo' })
    await store.start(legacy, actor)
    const first = record({ method: 'OIDC', identity_id: identity, namespace: 'team-a', service_account: legacy.service_account, subject: x })
    await store.start(first, actor)
    expect(await store.get(legacy.id)).toMatchObject({ provider_id: 'kc', issuer, subject_id: 'sub-x' })
    const { rows: audited } = await admin.query(`SELECT action FROM ok_console.access_assignment_audit WHERE assignment_id = $1 ORDER BY event_id`, [legacy.id])
    expect(audited.map(row => row.action)).toEqual(['AssignmentStarted', 'AssignmentReconciled'])
    // The identity now names another person: refused while the earlier person has live records.
    await expect(store.start(record({ method: 'OIDC', identity_id: identity, namespace: 'ops', subject: y }), actor)).rejects.toMatchObject({ code: 'IDENTITY_REASSIGNED' })
    // A record without a subject cannot join them either.
    await expect(store.start(record({ method: 'OIDC', identity_id: identity, namespace: 'ops' }), actor)).rejects.toMatchObject({ code: 'IDENTITY_REASSIGNED' })
    // Adopted means set once.
    await expect(admin.query(`UPDATE ok_console.access_assignments SET subject_id = 'sub-y' WHERE id = $1`, [legacy.id])).rejects.toThrow()
    // Final guard (036 trigger), past the store: same identity and ServiceAccount, another subject.
    await expect(admin.query(`INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method, identity_id, scope,
        namespace, preset, service_account, owner, state, created_by, provider_id, issuer, subject_id)
      VALUES ($1, '${ENV}', '${TENANT}', 'cluster-native', 'OIDC', $2, 'Namespace', 'ops', 'Viewer', $3, 'console', 'Pending', 'a', 'kc', $4, 'sub-y')`,
    [randomUUID(), identity, legacy.service_account, issuer])).rejects.toThrow('belongs to another person')
  })

  it('036: the subject shape is enforced (OIDC only, https issuer, all or nothing)', async () => {
    const insert = (values) => admin.query(`INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method, identity_id, scope,
        namespace, preset, service_account, owner, state, created_by, provider_id, issuer, subject_id)
      VALUES ($1, '${ENV}', '${TENANT}', 'cluster-native', $2, $3, 'Namespace', 'demo', 'Viewer', 'ok-dev-aaaaaaaaaaaa', 'console', 'Pending', 'a', $4, $5, $6)`,
    [randomUUID(), ...values])
    await expect(insert(['Local', randomUUID(), 'kc', 'https://idp.example.test', 'sub'])).rejects.toThrow()
    await expect(insert(['OIDC', 'x', 'kc', 'http://idp.example.test', 'sub'])).rejects.toThrow()
    await expect(insert(['OIDC', 'y', 'kc', null, 'sub'])).rejects.toThrow()
    await expect(insert(['OIDC', 'w', null, 'https://idp.example.test', 'sub'])).rejects.toThrow()
    await expect(insert(['OIDC', 'v', 'kc', 'https://idp.example.test', null])).rejects.toThrow()
    await expect(insert(['OIDC', 'z', 'kc', 'https://idp.example.test', 'sub'])).resolves.toBeDefined()
    // Revoking always names when and by whom removal was requested.
    const id = randomUUID()
    await admin.query(`INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method, identity_id, scope, namespace, preset,
      service_account, owner, state, created_by) VALUES ($1, '${ENV}', '${TENANT}', 'cluster-native', 'Local', $2, 'Namespace', 'demo', 'Viewer',
      'ok-dev-bbbbbbbbbbbb', 'console', 'Pending', 'a')`, [id, randomUUID()])
    await expect(admin.query(`UPDATE ok_console.access_assignments SET state = 'Revoking', revocation_requested_at = now() WHERE id = $1`, [id])).rejects.toThrow()
  })

  it('036: a requested revocation is Revoking until confirmed; it never returns to a granting state', async () => {
    const input = record()
    await store.start(input, actor)
    const uid = randomUUID()
    await store.transition(input.id, { from: ['Pending'], to: 'Applied', serviceAccountUid: uid, targetStatus: {}, actorId: 'admin-1', action: 'AssignmentApplied', correlationId: 'c' })
    const requested = await store.requestRevocation(input.id, { actorId: 'admin-2', correlationId: 'r1', clusterUid: randomUUID() })
    expect(requested).toMatchObject({ state: 'Revoking', revocation_requested_by: 'admin-2' })
    expect(requested.revocation_requested_at).toBeInstanceOf(Date)
    expect(await store.applied()).toEqual([])
    expect(await store.requestRevocation(input.id, { actorId: 'admin-3', correlationId: 'r2' })).toBeUndefined()
    expect(await foreign.requestRevocation(input.id, { actorId: 'x', correlationId: 'x' })).toBeUndefined()
    await expect(admin.query(`UPDATE ok_console.access_assignments SET state = 'Applied' WHERE id = $1`, [input.id])).rejects.toThrow()
    await expect(admin.query(`UPDATE ok_console.access_assignments SET revocation_requested_by = 'someone' WHERE id = $1`, [input.id])).rejects.toThrow()
    // A failed attempt changes nothing but the observed status; the confirmation completes it.
    expect(await store.revocationFailed(input.id, { targetStatus: { serviceAccount: 'Present' }, actorId: 'reconciler', correlationId: 'r3' })).toMatchObject({ state: 'Revoking' })
    const revoked = await store.transition(input.id, { from: ['Revoking'], to: 'Revoked', targetStatus: { serviceAccount: 'Absent' }, actorId: 'reconciler',
      action: 'AssignmentRevoked', correlationId: 'r4' })
    expect(revoked).toMatchObject({ state: 'Revoked', revocation_requested_by: 'admin-2' })
    const { rows } = await admin.query(`SELECT action, occurred_at FROM ok_console.access_assignment_audit WHERE assignment_id = $1
      UNION ALL SELECT action, occurred_at FROM ok_console.access_assignment_revocation_audit WHERE assignment_id = $1 ORDER BY occurred_at`, [input.id])
    expect(rows.map(row => row.action)).toEqual(['AssignmentStarted', 'AssignmentApplied', 'RevocationRequested', 'RevocationFailed', 'AssignmentRevoked'])
    await expect(admin.query('DELETE FROM ok_console.access_assignment_revocation_audit')).rejects.toThrow('append-only')
    // Every start replays the whole chain, and a Console 1.3.0 after a rollback replays 001-035: both must still apply
    // with revocation requests recorded (lab finding: 024 re-adds its audit action list).
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    for (const file of files) await admin.query(await readFile(new URL(file, directory), 'utf8'))
    for (const file of files.filter(name => name < '036')) await admin.query(await readFile(new URL(file, directory), 'utf8'))
    // The same namespace is free again only after the confirmed removal.
    await expect(store.start({ ...record(), identity_id: input.identity_id, service_account: input.service_account }, actor)).resolves.toBeDefined()
  })
})
