// @vitest-environment node
// Migration 032 and the lifecycle store on a real PostgreSQL (OK_CONSOLE_TEST_POSTGRES_URL, disposable database), with
// the same contract checks against the memory store: claim and start event in one transaction, unique live identity,
// conditional finish, DB-only interruption, re-check resolution, open anchors and the append-only event table.
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMemoryLifecycleStore, createPostgresLifecycleStore } from './store.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const pgSuite = connectionString ? describe : describe.skip

type Store = ReturnType<typeof createMemoryLifecycleStore>
const base = (operationId: string, extra: Record<string, unknown> = {}) => ({ operationId, tenantId: 'tenant', clusterId: 'cluster-local',
  clusterUid: 'uid-1', namespace: 'team-a', release: 'podinfo', action: 'install', actorId: 'Local:editor', actorDisplay: 'Editor',
  serviceAccount: 'ok-dev-editor', serviceAccountUid: 'uid-sa', correlationId: 'corr', ...extra })
const deployment = (id = randomUUID()) => ({ id, tenantId: 'tenant', clusterId: 'cluster-local', clusterUid: 'uid-1', namespace: 'team-a',
  release: 'podinfo', sourceId: '00000000-0000-4000-8000-000000000001', app: 'podinfo', environment: 'dev', createdBy: 'Local:editor' })

function contract(name: string, make: () => Promise<Store> | Store) {
  describe(name, () => {
    it('claims a first install with its start event; concurrent installs conflict; finish releases the claim', async () => {
      const store = await make()
      const op1 = randomUUID()
      const claimed = await store.claimInstall(deployment(), { ...base(op1), type: 'operation_started', anchorName: 'ok-dev-editor-cred-a', expected: { action: 'install' } })
      expect(claimed.record).toMatchObject({ state: 'Installing', claimingOperation: op1 })
      expect(await store.claimInstall(deployment(), { ...base(randomUUID()), type: 'operation_started' })).toEqual({ conflict: 'in-progress' })
      const fields = { revision: 1, objectSetDigest: 'sha256:x', commit: 'a'.repeat(40), objects: [{ key: 'k', uid: 'u', fieldManager: 'helm' }], valuesDigests: [{ path: 'v', digest: 'd' }] }
      expect(await store.finish(claimed.record!.id, randomUUID(), { state: 'Deployed', fields }, { ...base(op1), type: 'operation_outcome', outcome: 'succeeded' })).toBe(false)
      expect(await store.finish(claimed.record!.id, op1, { state: 'Deployed', fields }, { ...base(op1), type: 'operation_outcome', outcome: 'succeeded' })).toBe(true)
      const record = (await store.get(claimed.record!.id))!
      expect(record).toMatchObject({ state: 'Deployed', claimingOperation: null, revision: 1, objects: fields.objects, valuesDigests: fields.valuesDigests })
      expect(await store.claimInstall(deployment(), { ...base(randomUUID()), type: 'operation_started' })).toEqual({ conflict: 'exists' })
      expect((await store.history(record.id)).map(event => event.type)).toEqual(['operation_started', 'operation_outcome'])
    })
    it('upgrade claims only Deployed and unclaimed records; interruption is DB-only; re-check resolves NeedsAttention', async () => {
      const store = await make()
      const op1 = randomUUID()
      const { record } = await store.claimInstall(deployment(), { ...base(op1), type: 'operation_started' })
      await store.finish(record!.id, op1, { state: 'Deployed', fields: { revision: 1 } }, { ...base(op1), type: 'operation_outcome', outcome: 'succeeded' })
      const op2 = randomUUID()
      expect((await store.claim(record!.id, 'upgrade', { ...base(op2, { action: 'upgrade' }), type: 'operation_started' })).record!.state).toBe('Upgrading')
      expect(await store.claim(record!.id, 'upgrade', { ...base(randomUUID(), { action: 'upgrade' }), type: 'operation_started' })).toEqual({ conflict: 'in-progress' })
      expect(await store.interrupt(new Set([op2]), 'corr')).toBe(0)
      expect(await store.interrupt(new Set(), 'corr')).toBe(1)
      expect((await store.get(record!.id))!).toMatchObject({ state: 'NeedsAttention', claimingOperation: null })
      expect((await store.history(record!.id)).at(-1)).toMatchObject({ type: 'interrupted', operationId: op2, outcome: 'needs_attention' })
      expect(await store.finish(record!.id, op2, { state: 'Deployed' }, { ...base(op2), type: 'operation_outcome' })).toBe(false)
      const op3 = randomUUID()
      expect(await store.resolve(record!.id, { state: 'Deployed', fields: { revision: 2 } }, { ...base(op3, { action: 'recheck' }), type: 'recheck', outcome: 'succeeded' })).toBe(true)
      expect((await store.get(record!.id))!).toMatchObject({ state: 'Deployed', revision: 2 })
      expect(await store.resolve(record!.id, { state: 'Deployed' }, { ...base(op3, { action: 'recheck' }), type: 'recheck' })).toBe(false)
    })
    it('persists an early-refused preflight (M2 S-8): start without ServiceAccount or anchor, requested names, mapped code; no open anchor', async () => {
      const store = await make()
      const op = randomUUID()
      const early = base(op, { serviceAccount: null, serviceAccountUid: null })
      await store.event({ ...early, type: 'preflight_started', inputs: { sourceId: 's', app: 'podinfo', ref: 'v1', environment: 'dev' } })
      await store.event({ ...early, type: 'preflight_rejected', errorCode: 'CATALOG_NO_PERSONAL_MAPPING' })
      await store.event({ ...base(randomUUID()), type: 'preflight_rejected', errorCode: 'SOURCE_REF_NOT_FOUND' })
      const own = await store.rejected('tenant', 'Local:editor')
      expect(own.find(event => event.operationId === op)).toMatchObject({ type: 'preflight_rejected', errorCode: 'CATALOG_NO_PERSONAL_MAPPING',
        serviceAccount: null, anchorName: null, tokenJti: null })
      expect(own.map(event => event.errorCode)).toEqual(['SOURCE_REF_NOT_FOUND', 'CATALOG_NO_PERSONAL_MAPPING'])
      expect(await store.rejected('tenant', 'Local:someone-else')).toEqual([])
      expect((await store.openAnchors()).some(entry => entry.operationId === op)).toBe(false)
    })
    it('records at most one preflight outcome per operation (v1.2.6 G3); starts without one are listed until closed', async () => {
      const store = await make()
      const [done, orphan, raced] = [randomUUID(), randomUUID(), randomUUID()]
      for (const op of [done, orphan, raced]) await store.event({ ...base(op), type: 'preflight_started' })
      expect(await store.event({ ...base(done), type: 'preflight_completed' })).toBe(true)
      // A retry after an unclear commit, or a recovery, never adds a second, contradictory outcome.
      expect(await store.event({ ...base(done), type: 'preflight_rejected', errorCode: 'CATALOG_AUDIT_UNAVAILABLE' })).toBe(false)
      expect(await store.event({ ...base(done), type: 'preflight_completed' })).toBe(false)
      expect((await store.rejected('tenant', null)).some(event => event.operationId === done)).toBe(false)
      const written = await Promise.all([store.event({ ...base(raced), type: 'preflight_completed' }),
        store.event({ ...base(raced), type: 'preflight_rejected', errorCode: 'INTERRUPTED' })])
      expect(written.filter(Boolean)).toHaveLength(1)
      const orphans = await store.orphanedPreflights()
      expect(orphans.map(event => event.operationId)).toEqual([orphan])
      expect(orphans[0]).toMatchObject({ type: 'preflight_started', tenantId: 'tenant', actorId: 'Local:editor', serviceAccount: 'ok-dev-editor', action: 'install' })
      expect(await store.event({ ...base(orphan), type: 'preflight_rejected', errorCode: 'INTERRUPTED' })).toBe(true)
      expect(await store.orphanedPreflights()).toEqual([])
    })
    it('lists open anchors: known UIDs to delete, unknown UIDs and UID conflicts terminal, absent ones closed', async () => {
      const store = await make()
      const [known, unknown, closed, conflict] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      for (const op of [known, unknown, closed, conflict]) await store.event({ ...base(op), type: 'preflight_started', anchorName: `ok-dev-editor-cred-${op.slice(0, 8)}` })
      await store.event({ ...base(known), type: 'anchor_created', anchorUid: 'uid-known' })
      // token_issued (M2 §6 step 5) is accepted by the schema and keeps the anchor open until its deletion is confirmed.
      await store.event({ ...base(known), type: 'token_issued', anchorUid: 'uid-known', tokenJti: 'jti-known', requestedSeconds: 600, actualSeconds: 600 })
      await store.event({ ...base(unknown), type: 'cleanup_required', errorCode: 'anchor-unknown' })
      await store.event({ ...base(closed), type: 'anchor_created', anchorUid: 'uid-closed' })
      await store.event({ ...base(closed), type: 'anchor_absent', anchorUid: 'uid-closed' })
      await store.event({ ...base(conflict), type: 'anchor_created', anchorUid: 'uid-conflict' })
      await store.event({ ...base(conflict), type: 'cleanup_required', anchorUid: 'uid-conflict', errorCode: 'uid-mismatch' })
      const open = (await store.openAnchors()).filter(entry => [known, unknown, closed, conflict].includes(entry.operationId))
      expect(open.find(entry => entry.operationId === known)).toMatchObject({ anchorUid: 'uid-known', terminal: false, clusterUid: 'uid-1', namespace: 'team-a' })
      expect(open.find(entry => entry.operationId === unknown)).toMatchObject({ anchorUid: null, terminal: true })
      expect(open.find(entry => entry.operationId === conflict)).toMatchObject({ terminal: true })
      expect(open.some(entry => entry.operationId === closed)).toBe(false)
    })
  })
}

contract('memory lifecycle store', () => createMemoryLifecycleStore())

pgSuite('PostgreSQL lifecycle store (032)', () => {
  let pool: pg.Pool
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 4 })
    const directory = new URL('../../security/postgres/', import.meta.url)
    // Applied twice: 032 is re-applicable.
    for (let round = 0; round < 2; round++) {
      for (const file of (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), 'utf8'))
    }
  })
  // The database is disposable; events are append-only, so test rows (own installation keys) are left in place.
  afterAll(async () => { await pool?.end() })
  const make = () => createPostgresLifecycleStore({ pool, installation: `test-${randomUUID()}` }) as unknown as Store
  contract('PostgreSQL store contract', make)

  it('an outcome write waits for an outcome commit still in flight and then sees it (unclear acknowledgement, v1.2.6 G3)', async () => {
    const installation = `test-${randomUUID()}`
    const store = createPostgresLifecycleStore({ pool, installation }) as unknown as Store
    const op = randomUUID()
    await store.event({ ...base(op), type: 'preflight_started' })
    // Another session holds the operation's outcome lock with an uncommitted completion, as a commit whose answer is lost.
    const other = await pool.connect()
    try {
      await other.query('BEGIN')
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-catalog-preflight:' || $1 || ':' || $2, 0))`, [installation, op])
      await other.query(`INSERT INTO ok_console.catalog_operation_events (id, installation, operation_id, tenant_id, cluster_id, cluster_uid, namespace,
        release_name, event_type, action, actor_id, actor_display, correlation_id) VALUES ($1, $2, $3, 'tenant', 'cluster-local', 'uid-1', 'team-a',
        'podinfo', 'preflight_completed', 'install', 'Local:editor', 'Editor', 'corr')`, [randomUUID(), installation, op])
      let settled = false
      const rejection = store.event({ ...base(op), type: 'preflight_rejected', errorCode: 'CATALOG_AUDIT_UNAVAILABLE' }).finally(() => { settled = true })
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(settled).toBe(false)
      await other.query('COMMIT')
      expect(await rejection).toBe(false)
    } finally { other.release() }
    const { rows } = await pool.query(`SELECT event_type FROM ok_console.catalog_operation_events WHERE installation = $1 AND operation_id = $2 ORDER BY seq`, [installation, op])
    expect(rows.map(row => row.event_type)).toEqual(['preflight_started', 'preflight_completed'])
  })
  it('keeps events append-only, also for the owner', async () => {
    const store = make()
    const op = randomUUID()
    await store.event({ ...base(op), type: 'preflight_started' })
    await expect(pool.query("UPDATE ok_console.catalog_operation_events SET error_code = 'X' WHERE operation_id = $1", [op])).rejects.toThrow(/append-only/)
    await expect(pool.query('DELETE FROM ok_console.catalog_operation_events WHERE operation_id = $1', [op])).rejects.toThrow(/append-only/)
  })
  it('refuses inconsistent states and unknown event types', async () => {
    await expect(pool.query(`INSERT INTO ok_console.catalog_deployments (id, installation, tenant_id, cluster_id, cluster_uid, namespace, release_name,
      source_id, app_name, state, created_by) VALUES ($1, 'x', 't', 'c', 'u', 'team-a', 'r', $1, 'a', 'Installing', 'me')`, [randomUUID()])).rejects.toThrow()
    await expect(createPostgresLifecycleStore({ pool, installation: 'x' }).event({ ...base(randomUUID()), type: 'something_else' })).rejects.toThrow()
  })
})
