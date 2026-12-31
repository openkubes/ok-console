// @vitest-environment node
// UAM-1 M1 (ADR-Platform-052): migration 033 and the Console access store on real PostgreSQL under the least-privilege
// runtime grants of files/runtime-roles.sql, in its own disposable database (created and dropped here).
import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createConsoleAccessStore, fenceDifferences } from './store.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const ENV = 'dev'
const TENANT = 'operators'
const directory = new URL('../security/postgres/', import.meta.url)
const PROVIDER = 'keycloak'

suite('Console access on PostgreSQL (033, 034, 035)', () => {
  let admin, runtime, store, foreign, maintenance, files
  const database = `console_access_${randomBytes(6).toString('hex')}`
  const actor = (authorize = async () => true) => ({ actorId: 'admin-1', correlationId: 'corr-1', authorize })
  const replay = async (names) => { for (const file of names) await admin.query(await readFile(new URL(file, directory), 'utf8')) }

  beforeAll(async () => {
    maintenance = new pg.Client({ connectionString: url })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(url)
    isolated.pathname = `/${database}`
    admin = new pg.Pool({ connectionString: isolated.toString(), max: 2 })
    files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    // Twice: every start replays the whole chain.
    for (let pass = 0; pass < 2; pass++) await replay(files)
    // The runtime grants of files/runtime-roles.sql for 033.
    await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okaccess_runtime') THEN CREATE ROLE okaccess_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
      END $$;
      GRANT USAGE ON SCHEMA ok_console TO okaccess_runtime;
      GRANT SELECT, INSERT, UPDATE ON ok_console.federated_users, ok_console.console_access_grants, ok_console.console_access_options TO okaccess_runtime;
      GRANT INSERT ON ok_console.console_access_audit TO okaccess_runtime;
      GRANT SELECT, UPDATE ON ok_console.console_access_fence TO okaccess_runtime;
      GRANT USAGE ON SEQUENCE ok_console.console_access_audit_id_seq TO okaccess_runtime;`)
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'okaccess_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 4 })
    store = createConsoleAccessStore(runtime, { environmentId: ENV, tenantId: TENANT })
    foreign = createConsoleAccessStore(runtime, { environmentId: ENV, tenantId: 'tenant-b' })
  }, 60000)
  beforeEach(async () => { await admin.query('TRUNCATE ok_console.federated_users, ok_console.console_access_grants, ok_console.console_access_audit, ok_console.console_access_options') })
  afterAll(async () => {
    await runtime?.end()
    await admin?.end()
    await maintenance?.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {})
    await maintenance?.end()
  })

  const grant = (overrides = {}) => store.grant({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice', clusterIds: ['cluster-a'],
    namespaceScope: 'All', namespaces: [], level: 'Viewer', ...overrides }, actor())
  const audit = async () => (await admin.query('SELECT action, cluster_id, actor_id FROM ok_console.console_access_audit ORDER BY id')).rows

  it('records a federated sign-in once and refreshes it later, with no access', async () => {
    const first = await store.recordSignIn({ providerId: PROVIDER, subjectId: 'sub-alice', displayName: 'Alice', email: 'alice@example.test' })
    expect(await store.federatedUsers()).toMatchObject([{ verified_email: 'alice@example.test' }])
    // A legacy writer changes the address without attesting verification.
    await admin.query("UPDATE ok_console.federated_users SET email='legacy@example.test', last_sign_in_at=clock_timestamp() WHERE id=$1", [first.id])
    expect(await store.federatedUsers()).toMatchObject([{ verified_email: null }])
    const again = await store.recordSignIn({ providerId: PROVIDER, subjectId: 'sub-alice', displayName: 'Alice Example', email: null })
    expect(again.id).toBe(first.id)
    expect(again).toMatchObject({ display_name: 'Alice Example', email: null, state: 'Active' })
    expect(await store.activeFor({ providerId: PROVIDER, subjectId: 'sub-alice' })).toEqual([])
    expect(await foreign.federatedUsers()).toEqual([])
  })

  it('grants several clusters in one audited transaction and supersedes an earlier grant of the same cluster', async () => {
    await grant({ clusterIds: ['cluster-b', 'cluster-a'] })
    await grant({ clusterIds: ['cluster-a'], namespaceScope: 'Selected', namespaces: ['team-a'] })
    const active = await store.activeFor({ providerId: PROVIDER, subjectId: 'sub-alice' })
    expect(active.map(row => [row.cluster_id, row.namespace_scope, row.namespaces])).toEqual([['cluster-a', 'Selected', ['team-a']], ['cluster-b', 'All', []]])
    expect(await audit()).toEqual([
      { action: 'Granted', cluster_id: 'cluster-b', actor_id: 'admin-1' }, { action: 'Granted', cluster_id: 'cluster-a', actor_id: 'admin-1' },
      { action: 'Superseded', cluster_id: 'cluster-a', actor_id: 'admin-1' }, { action: 'Granted', cluster_id: 'cluster-a', actor_id: 'admin-1' }])
    expect(await foreign.activeFor({ providerId: PROVIDER, subjectId: 'sub-alice' })).toEqual([])
  })

  it('writes nothing when the actor is refused inside the transaction', async () => {
    await expect(store.grant({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice', clusterIds: ['cluster-a'], namespaceScope: 'All',
      namespaces: [], level: 'Viewer' }, actor(async () => false))).rejects.toMatchObject({ status: 403 })
    expect((await admin.query('SELECT count(*)::int AS n FROM ok_console.console_access_grants')).rows[0].n).toBe(0)
    expect(await audit()).toEqual([])
  })

  it('revokes with audit; a revoked grant is final and can never become active again', async () => {
    const [row] = await grant()
    const revoked = await store.revoke(row.id, actor())
    expect(revoked).toMatchObject({ id: row.id, state: 'Revoked', revoked_by: 'admin-1' })
    expect(await store.revoke(row.id, actor())).toBeUndefined()
    expect(await store.activeFor({ providerId: PROVIDER, subjectId: 'sub-alice' })).toEqual([])
    // Not even the runtime role, by a direct statement, can restore or edit it.
    await expect(runtime.query(`UPDATE ok_console.console_access_grants SET state='Active', revoked_at=NULL, revoked_by=NULL WHERE id=$1`, [row.id]))
      .rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`UPDATE ok_console.console_access_grants SET revoked_by='someone' WHERE id=$1`, [row.id])).rejects.toMatchObject({ code: '42501' })
    expect(await audit()).toEqual([{ action: 'Granted', cluster_id: 'cluster-a', actor_id: 'admin-1' }, { action: 'Revoked', cluster_id: 'cluster-a', actor_id: 'admin-1' }])
  })

  it('keeps identity and scope of an active grant immutable, and new grants start Active', async () => {
    const [row] = await grant()
    await expect(runtime.query(`UPDATE ok_console.console_access_grants SET cluster_id='cluster-z' WHERE id=$1`, [row.id])).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`UPDATE ok_console.console_access_grants SET namespace_scope='Selected', namespaces='{x}' WHERE id=$1`, [row.id]))
      .rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
      namespace_scope, level, state, created_by, revoked_at, revoked_by) VALUES (gen_random_uuid(), 'dev', 'operators', 'OIDC', 'keycloak', 'sub-x',
      'cluster-a', 'All', 'Viewer', 'Revoked', 'a', now(), 'a')`)).rejects.toMatchObject({ code: '23514' })
  })

  it('refuses invalid shapes and a second active grant of one user and cluster', async () => {
    await expect(grant({ namespaceScope: 'All', namespaces: ['x'] })).rejects.toMatchObject({ code: '23514' })
    await expect(grant({ namespaceScope: 'Selected', namespaces: [] })).rejects.toMatchObject({ code: '23514' })
    await expect(grant({ level: 'Editor' })).rejects.toMatchObject({ code: '23514' })
    await expect(grant({ clusterIds: ['Cluster_A'] })).rejects.toMatchObject({ code: '23514' })
    await grant()
    await expect(runtime.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
      namespace_scope, level, created_by) VALUES (gen_random_uuid(), 'dev', 'operators', 'OIDC', 'keycloak', 'sub-alice', 'cluster-a', 'All', 'Viewer', 'a')`))
      .rejects.toMatchObject({ code: '23505' })
  })

  it('gives the runtime no DELETE on directory, grants or audit, and no UPDATE on the audit', async () => {
    await store.recordSignIn({ providerId: PROVIDER, subjectId: 'sub-alice', displayName: 'Alice' })
    await grant()
    for (const statement of ['DELETE FROM ok_console.federated_users', 'DELETE FROM ok_console.console_access_grants',
      'DELETE FROM ok_console.console_access_audit', `UPDATE ok_console.console_access_audit SET actor_id='x'`]) {
      await expect(runtime.query(statement)).rejects.toMatchObject({ code: '42501' })
    }
  })

  it('rollback: the previous release replays its own migrations on this schema; withdrawn grants stay withdrawn on roll-forward', async () => {
    const [kept] = await grant({ clusterIds: ['cluster-a'] })
    const [withdrawn] = await grant({ subjectId: 'sub-bob', clusterIds: ['cluster-b'] })
    await store.revoke(withdrawn.id, actor())
    // v1.2.7 ships 001–032 only and applies them on every start.
    await replay(files.filter(name => name < '033'))
    // Roll forward: the full chain again.
    await replay(files)
    const rows = (await admin.query('SELECT id, state FROM ok_console.console_access_grants ORDER BY created_at')).rows
    expect(rows).toEqual([{ id: kept.id, state: 'Active' }, { id: withdrawn.id, state: 'Revoked' }])
    expect(await store.activeFor({ providerId: PROVIDER, subjectId: 'sub-bob' })).toEqual([])
    // A replay never re-records the fence: the migration's ON CONFLICT keeps the first identity.
    expect(await store.fence()).toMatchObject({ paused: false, differences: [], recordedBy: 'migration' })
  })

  it('database recovery: a copy of the database pauses Console access until a Super Admin resumes it (audited)', async () => {
    expect(await store.fence()).toMatchObject({ paused: false, recordedBy: 'migration' })
    const [restoredLater] = await grant({ subjectId: 'sub-carol', clusterIds: ['cluster-c'] })
    // "Backup": a byte copy of this database, then the grant is withdrawn in the original.
    const copy = `${database}_copy`
    await runtime.end(); await admin.end()
    await maintenance.query(`CREATE DATABASE ${copy} TEMPLATE ${database}`)
    const reopen = (name, user) => {
      const target = new URL(url); target.pathname = `/${name}`
      if (user) { target.username = 'okaccess_runtime'; target.password = 'disposable-runtime-only' }
      return new pg.Pool({ connectionString: target.toString(), max: 2 })
    }
    admin = reopen(database); runtime = reopen(database, true)
    store = createConsoleAccessStore(runtime, { environmentId: ENV, tenantId: TENANT })
    foreign = createConsoleAccessStore(runtime, { environmentId: ENV, tenantId: 'tenant-b' })
    await store.revoke(restoredLater.id, actor())
    // "Restore": the Console now runs on the copy, where the withdrawn grant is still Active.
    const copyRuntime = reopen(copy, true), copyAdmin = reopen(copy)
    try {
      const restored = createConsoleAccessStore(copyRuntime, { environmentId: ENV, tenantId: TENANT })
      expect((await restored.activeFor({ providerId: PROVIDER, subjectId: 'sub-carol' })).map(row => row.id)).toEqual([restoredLater.id])
      expect(await restored.fence()).toMatchObject({ paused: true, differences: ['database'], recordedBy: 'migration' })
      // Replaying the migrations on start does not clear the pause.
      for (const file of files) await copyAdmin.query(await readFile(new URL(file, directory), 'utf8'))
      expect((await restored.fence()).paused).toBe(true)
      // Where the control functions are restricted (some managed services), the runtime cannot read them: that refused
      // call must not abort the Resume or Move transaction (in this copy only; the revoke is per database).
      await copyAdmin.query('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC')
      await expect(copyRuntime.query('SELECT system_identifier FROM pg_control_system()')).rejects.toMatchObject({ code: '42501' })
      // Only a Super Admin resumes, inside a transaction that rechecks the actor.
      await expect(restored.resume(actor(async () => false))).rejects.toMatchObject({ code: 'ACCESS_ACTOR_REFUSED' })
      expect((await restored.fence()).paused).toBe(true)
      await restored.resume(actor())
      expect(await restored.fence()).toMatchObject({ paused: false, differences: [], recordedBy: 'admin-1' })
      expect(await restored.move({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-carol', seeAllClusters: false }, actor())).toBe(true)
      expect((await copyAdmin.query(`SELECT action, grant_id, actor_id FROM ok_console.console_access_audit WHERE action = 'Resumed'`)).rows)
        .toEqual([{ action: 'Resumed', grant_id: null, actor_id: 'admin-1' }])
      // The runtime can neither delete the fence nor insert a second one.
      await expect(copyRuntime.query('DELETE FROM ok_console.console_access_fence')).rejects.toMatchObject({ code: '42501' })
      await expect(copyRuntime.query(`INSERT INTO ok_console.console_access_fence (database_oid, grants_oid, recorded_by) VALUES (1, 1, 'x')`))
        .rejects.toMatchObject({ code: '42501' })
    } finally {
      await copyRuntime.end(); await copyAdmin.end()
      await maintenance.query(`DROP DATABASE IF EXISTS ${copy}`)
    }
    // The original database was never paused.
    expect((await store.fence()).paused).toBe(false)
  })

  // UAM-1 M2 (034): All clusters and See all clusters.
  it('stores All clusters as cluster "*": superseded only by another All-clusters grant, combined with cluster grants', async () => {
    const alice = { method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice' }
    await store.grant({ ...alice, clusterIds: ['cluster-a'], namespaceScope: 'All', namespaces: [], level: 'Viewer' }, actor())
    const [first] = await store.grant({ ...alice, clusterIds: ['*'], namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer' }, actor())
    expect((await store.activeFor(alice)).map(row => row.cluster_id)).toEqual(['*', 'cluster-a'])
    const [second] = await store.grant({ ...alice, clusterIds: ['*'], namespaceScope: 'All', namespaces: [], level: 'Viewer' }, actor())
    expect((await store.activeFor(alice)).map(row => [row.cluster_id, row.namespace_scope])).toEqual([['*', 'All'], ['cluster-a', 'All']])
    const { rows } = await admin.query(`SELECT action, cluster_id FROM ok_console.console_access_audit WHERE grant_id = ANY($1::uuid[]) ORDER BY id`, [[first.id, second.id]])
    expect(rows).toEqual([{ action: 'Granted', cluster_id: '*' }, { action: 'Superseded', cluster_id: '*' }, { action: 'Granted', cluster_id: '*' }])
    // Revoked stays final for an All-clusters grant too.
    await store.revoke(second.id, actor())
    await expect(runtime.query(`UPDATE ok_console.console_access_grants SET state = 'Active', revoked_at = NULL, revoked_by = NULL WHERE id = $1`, [second.id]))
      .rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method, provider_id, subject_id, cluster_id,
        namespace_scope, namespaces, level, created_by) VALUES (gen_random_uuid(), $1, $2, 'OIDC', $3, 'sub-x', '**', 'All', '{}', 'Viewer', 'x')`, [ENV, TENANT, PROVIDER]))
      .rejects.toMatchObject({ code: '23514' })
  })

  it('switches See all clusters in place with one audit row per real change; the runtime cannot delete options', async () => {
    const bob = { method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-bob' }
    expect(await store.optionsFor(bob)).toBeUndefined()
    expect(await store.setSeeAllClusters({ ...bob, enabled: true }, actor())).toBe(true)
    expect(await store.setSeeAllClusters({ ...bob, enabled: true }, actor())).toBe(false)
    expect(await store.optionsFor(bob)).toMatchObject({ see_all_clusters: true, updated_by: 'admin-1' })
    expect(await store.setSeeAllClusters({ ...bob, enabled: false }, actor())).toBe(true)
    expect((await store.listOptions()).map(row => [row.subject_id, row.see_all_clusters])).toEqual([['sub-bob', false]])
    expect(await foreign.optionsFor(bob)).toBeUndefined()
    const { rows } = await admin.query(`SELECT action, actor_id, subject_id, grant_id, cluster_id FROM ok_console.console_access_audit ORDER BY id`)
    expect(rows).toEqual([
      { action: 'SeeAllClustersOn', actor_id: 'admin-1', subject_id: 'sub-bob', grant_id: null, cluster_id: null },
      { action: 'SeeAllClustersOff', actor_id: 'admin-1', subject_id: 'sub-bob', grant_id: null, cluster_id: null }])
    await expect(store.setSeeAllClusters({ ...bob, enabled: true }, actor(async () => false))).rejects.toMatchObject({ code: 'ACCESS_ACTOR_REFUSED' })
    expect(await store.optionsFor(bob)).toMatchObject({ see_all_clusters: false })
    await expect(runtime.query('DELETE FROM ok_console.console_access_options')).rejects.toMatchObject({ code: '42501' })
  })

  it('UAM-1 M6: records a move once, audited, with See all clusters when asked; refuses without Console access or while paused', async () => {
    const dave = { method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-dave' }
    await expect(store.move({ ...dave, seeAllClusters: true }, actor())).rejects.toMatchObject({ status: 409, code: 'MOVE_NO_CONSOLE_ACCESS' })
    expect(await store.optionsFor(dave)).toBeUndefined()
    await grant({ subjectId: 'sub-dave', clusterIds: ['cluster-a'] })
    await expect(store.move({ ...dave, seeAllClusters: false }, actor(async () => false))).rejects.toMatchObject({ code: 'ACCESS_ACTOR_REFUSED' })
    expect(await store.move({ ...dave, seeAllClusters: true }, actor())).toBe(true)
    const [first] = (await store.listOptions()).filter(row => row.subject_id === 'sub-dave')
    expect(first).toMatchObject({ see_all_clusters: true, moved_by: 'admin-1' })
    expect(first.moved_at).toBeInstanceOf(Date)
    // A second move keeps the first time and never switches See all clusters off.
    expect(await store.move({ ...dave, seeAllClusters: false }, actor())).toBe(true)
    const [again] = (await store.listOptions()).filter(row => row.subject_id === 'sub-dave')
    expect(again).toMatchObject({ see_all_clusters: true, moved_at: first.moved_at })
    const { rows } = await admin.query(`SELECT action, subject_id, grant_id, cluster_id FROM ok_console.console_access_audit WHERE subject_id = 'sub-dave' ORDER BY id`)
    expect(rows.map(row => row.action)).toEqual(['Granted', 'SeeAllClustersOn', 'Moved', 'Moved'])
    expect(rows.slice(1).every(row => row.grant_id === null && row.cluster_id === null)).toBe(true)
    // The grant itself is untouched.
    expect((await store.activeFor(dave)).map(row => row.cluster_id)).toEqual(['cluster-a'])
    // Paused after a recovery: refused, nothing written.
    await admin.query(`UPDATE ok_console.console_access_fence SET timeline = 'FFFFFFFF' WHERE singleton`)
    await expect(store.move({ ...dave, seeAllClusters: false }, actor())).rejects.toMatchObject({ status: 409, code: 'ACCESS_PAUSED' })
    expect((await admin.query(`SELECT count(*)::int AS n FROM ok_console.console_access_audit WHERE action = 'Moved'`)).rows[0].n).toBe(2)
    await store.resume(actor())
    expect((await store.fence()).paused).toBe(false)
    // A move row must name its principal and no cluster.
    await expect(admin.query(`INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method, provider_id, subject_id, cluster_id)
      VALUES ('${ENV}', '${TENANT}', 'a', 'Moved', 'OIDC', 'p', 's', 'cluster-a')`)).rejects.toMatchObject({ constraint: 'console_access_audit_record' })
    await expect(admin.query(`UPDATE ok_console.console_access_options SET moved_at = now(), moved_by = 'x', method = 'Local' WHERE subject_id = 'sub-dave'`))
      .rejects.toMatchObject({ constraint: 'console_access_options_moved' })
  })

  it('compares only the identity components both sides know', () => {
    const recorded = { system_identifier: '1', timeline: '00000001', database_oid: '5', grants_oid: '9' }
    expect(fenceDifferences(recorded, { ...recorded })).toEqual([])
    expect(fenceDifferences(recorded, { ...recorded, timeline: '00000002' })).toEqual(['timeline'])
    expect(fenceDifferences(recorded, { ...recorded, system_identifier: '2', grants_oid: '10' })).toEqual(['instance', 'schema'])
    expect(fenceDifferences({ ...recorded, system_identifier: null, timeline: null }, { ...recorded, system_identifier: '7', timeline: '9' })).toEqual([])
    expect(fenceDifferences(undefined, recorded)).toEqual(['missing'])
  })
})
