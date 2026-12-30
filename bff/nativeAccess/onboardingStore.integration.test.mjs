// @vitest-environment node
// UAM-3a (037): onboarding requests, Console-managed profiles and the append-only audit on real PostgreSQL under the
// least-privilege runtime grants (runtime-roles.sql: SELECT, INSERT, UPDATE; INSERT on the audit; no DELETE), in a
// disposable database created and dropped here.
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, describe } from 'vitest'
import { createOnboardingStore, OnboardingConflict } from './onboardingStore.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const ENV = 'dev'
const TENANT = 'operators'
const directory = new URL('../security/postgres/', import.meta.url)
const UID = '12345678-1234-4234-8234-123456789abc'
const ENROLLMENT = '00000000-0000-4000-8000-000000000001'

suite('native onboarding on PostgreSQL (037)', () => {
  let admin, runtime, store, foreign, maintenance
  const database = `native_onboarding_${randomBytes(6).toString('hex')}`
  const actor = { actorId: 'admin-1', correlationId: 'corr', actorCurrent: async () => true }
  const hash = () => createHash('sha256').update(randomUUID()).digest('hex')
  const record = (overrides = {}) => ({ id: randomUUID(), clusterId: 'cluster-pull-a', kind: 'Setup', binding: 'Pull', clusterUid: UID,
    enrollmentId: ENROLLMENT, audience: 'https://kubernetes.default.svc.cluster.local', codeHash: hash(), windowSeconds: 1800, ...overrides })
  const submission = { apiServer: 'https://192.0.2.20:6443', apiCa: 'CA', caSha256: 'f'.repeat(64), issuerUid: randomUUID(), writerUid: randomUUID() }
  const profileOf = (sub = submission) => ({ id: randomUUID(), clusterName: 'pull-a', routeId: 'pull-a', apiServer: sub.apiServer,
    apiCa: '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n', issuerUid: sub.issuerUid, writerUid: sub.writerUid })
  const submitted = async (overrides = {}) => {
    const row = await store.start(record(overrides), actor)
    const consumed = await store.consume((await admin.query('SELECT code_hash FROM ok_console.native_onboarding_requests WHERE id = $1', [row.id])).rows[0].code_hash,
      async () => ({ submission, approveBy: Math.floor(Date.now() / 1000) + 2400 }))
    return consumed.row
  }

  beforeAll(async () => {
    maintenance = new pg.Client({ connectionString: url })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(url)
    isolated.pathname = `/${database}`
    admin = new pg.Pool({ connectionString: isolated.toString(), max: 2 })
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    for (let pass = 0; pass < 2; pass++) for (const file of files) await admin.query(await readFile(new URL(file, directory), 'utf8'))
    await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okonboard_runtime') THEN CREATE ROLE okonboard_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
      END $$;
      GRANT USAGE ON SCHEMA ok_console TO okonboard_runtime;
      GRANT SELECT, INSERT, UPDATE ON ok_console.native_cluster_profiles, ok_console.native_onboarding_requests TO okonboard_runtime;
      GRANT INSERT ON ok_console.native_onboarding_audit TO okonboard_runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okonboard_runtime;`)
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'okonboard_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 4 })
    store = createOnboardingStore(runtime, { environmentId: ENV, tenantId: TENANT })
    foreign = createOnboardingStore(runtime, { environmentId: ENV, tenantId: 'tenant-b' })
  }, 60000)
  beforeEach(async () => {
    await admin.query('ALTER TABLE ok_console.native_onboarding_audit DISABLE TRIGGER native_onboarding_audit_append_only')
    await admin.query('ALTER TABLE ok_console.native_cluster_profiles DISABLE TRIGGER native_cluster_profile_immutable')
    await admin.query('TRUNCATE ok_console.native_onboarding_requests, ok_console.native_cluster_profiles, ok_console.native_onboarding_audit')
    await admin.query('ALTER TABLE ok_console.native_onboarding_audit ENABLE TRIGGER native_onboarding_audit_append_only')
    await admin.query('ALTER TABLE ok_console.native_cluster_profiles ENABLE TRIGGER native_cluster_profile_immutable')
  })
  afterAll(async () => {
    await runtime?.end()
    await admin?.end()
    await maintenance?.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {})
    await maintenance?.end()
  })

  it('one open request per cluster; a code is consumed once; another tenant sees nothing', async () => {
    const first = await store.start(record(), actor)
    expect(first).toMatchObject({ state: 'Open', kind: 'Setup', cluster_uid: UID })
    await expect(store.start(record(), actor)).rejects.toEqual(new OnboardingConflict('ONBOARDING_PENDING'))
    const { rows: [{ code_hash: codeHash }] } = await admin.query('SELECT code_hash FROM ok_console.native_onboarding_requests WHERE id = $1', [first.id])
    expect(await foreign.consume(codeHash, async () => ({ refusal: 'x' }))).toBeUndefined()
    const refused = await store.consume(codeHash, async () => ({ refusal: 'token-claims-mismatch' }))
    expect(refused.refusal).toBe('token-claims-mismatch')
    expect(await store.consume(codeHash, async () => ({ submission, approveBy: 0 }))).toBeUndefined()
    expect((await store.request(first.id))).toMatchObject({ state: 'Refused', refusal: 'token-claims-mismatch', submission: null })
    expect(await foreign.pending()).toEqual([])
  })

  it('approval stores the profile generation and the request atomically; a failing activation rolls everything back', async () => {
    const request = await submitted()
    await expect(store.approve(request.id, profileOf(), { ...actor, activate: async () => { throw new Error('custody down') } })).rejects.toThrow('custody down')
    expect((await store.request(request.id)).state).toBe('Submitted')
    expect(await store.liveProfiles()).toEqual([])
    const { profile } = await store.approve(request.id, profileOf(), { ...actor, activate: async () => {} })
    expect(profile).toMatchObject({ state: 'Active', generation: 1, cluster_id: 'cluster-pull-a', binding: 'Pull', enrollment_id: ENROLLMENT })
    expect((await store.liveProfiles()).map(row => row.id)).toEqual([profile.id])
    await expect(store.approve(request.id, profileOf(), { ...actor, activate: async () => {} })).rejects.toEqual(new OnboardingConflict('NOT_PENDING'))
    const { rows } = await admin.query('SELECT action FROM ok_console.native_onboarding_audit ORDER BY event_id')
    expect(rows.map(row => row.action)).toEqual(['OnboardingStarted', 'SubmissionAccepted', 'OnboardingApproved'])
  })

  it('renewal replaces the previous generation; disable is pending until completed; final states are final', async () => {
    const first = await submitted()
    const { profile: one } = await store.approve(first.id, profileOf(), { ...actor, activate: async () => {} })
    const renewal = await submitted({ kind: 'Renew' })
    const { profile: two, previous } = await store.approve(renewal.id, profileOf(), { ...actor, activate: async () => {} })
    expect([previous.id, two.generation]).toEqual([one.id, 2])
    expect((await store.liveProfiles()).map(row => row.id)).toEqual([two.id])
    const pending = await store.requestDisable('cluster-pull-a', actor)
    expect(pending).toMatchObject({ state: 'DisablePending', disable_requested_by: 'admin-1' })
    await expect(store.requestDisable('cluster-pull-a', actor)).rejects.toEqual(new OnboardingConflict('NOT_ACTIVE'))
    // A new setup is refused while the cluster still has a live (disabling) profile.
    const blocked = await submitted()
    await expect(store.approve(blocked.id, profileOf(), { ...actor, activate: async () => {} })).rejects.toEqual(new OnboardingConflict('PROFILE_CHANGED'))
    expect(await store.completeDisable(two.id, { clusterId: 'cluster-pull-a' })).toMatchObject({ state: 'Disabled' })
    expect(await store.liveProfiles()).toEqual([])
    await expect(admin.query(`UPDATE ok_console.native_cluster_profiles SET state = 'Active' WHERE id = $1`, [two.id])).rejects.toThrow()
    await expect(admin.query(`UPDATE ok_console.native_cluster_profiles SET api_server = 'https://elsewhere.example' WHERE id = $1`, [one.id])).rejects.toThrow()
  })

  it('the audit is append-only and the runtime role can delete nothing', async () => {
    const request = await submitted()
    await store.approve(request.id, profileOf(), { ...actor, activate: async () => {} })
    await expect(admin.query('UPDATE ok_console.native_onboarding_audit SET detail = NULL')).rejects.toThrow('append-only')
    await expect(admin.query('DELETE FROM ok_console.native_onboarding_audit')).rejects.toThrow('append-only')
    for (const table of ['native_onboarding_requests', 'native_cluster_profiles', 'native_onboarding_audit']) {
      await expect(runtime.query(`DELETE FROM ok_console.${table}`)).rejects.toThrow(/permission denied/)
    }
    await expect(runtime.query('SELECT * FROM ok_console.native_onboarding_audit')).rejects.toThrow(/permission denied/)
  })

  it('requests expire after their window and are audited', async () => {
    const row = await store.start(record(), actor)
    await admin.query(`UPDATE ok_console.native_onboarding_requests SET created_at = clock_timestamp() - interval '31 minutes',
      expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [row.id])
    expect(await store.pending()).toEqual([])
    expect((await store.request(row.id)).state).toBe('Expired')
    await expect(store.start(record(), actor)).resolves.toMatchObject({ state: 'Open' })
  })

  it('m2: a code that expires during verification is refused and audited; the approval window stays within 60 minutes of the start', async () => {
    const codeOf = async id => (await admin.query('SELECT code_hash FROM ok_console.native_onboarding_requests WHERE id = $1', [id])).rows[0].code_hash
    const late = await store.start(record(), actor)
    await admin.query(`UPDATE ok_console.native_onboarding_requests SET expires_at = clock_timestamp() + interval '1 second' WHERE id = $1`, [late.id])
    const slow = async () => { await new Promise(resolve => setTimeout(resolve, 1500)); return { submission, approveBy: Math.floor(Date.now() / 1000) + 2400 } }
    expect((await store.consume(await codeOf(late.id), slow)).refusal).toBe('code-expired')
    expect(await store.request(late.id)).toMatchObject({ state: 'Refused', refusal: 'code-expired', submission: null })
    const { rows: audited } = await admin.query(`SELECT action, detail FROM ok_console.native_onboarding_audit WHERE request_id = $1 ORDER BY 1`, [late.id])
    expect(audited).toContainEqual(expect.objectContaining({ action: 'SubmissionRefused', detail: 'code-expired' }))
    // Submitted 50 minutes after the start: the window ends at 60 minutes, not 30 minutes after the submission.
    const near = await store.start(record({ clusterId: 'cluster-pull-b' }), actor)
    await admin.query(`UPDATE ok_console.native_onboarding_requests SET created_at = clock_timestamp() - interval '50 minutes',
      expires_at = clock_timestamp() + interval '5 minutes' WHERE id = $1`, [near.id])
    const { row } = await store.consume(await codeOf(near.id), async () => ({ submission, approveBy: Math.floor(Date.now() / 1000) + 2400 }))
    expect(row.state).toBe('Submitted')
    const { rows: [bounds] } = await admin.query(`SELECT expires_at <= created_at + interval '60 minutes' AS bounded,
      expires_at < clock_timestamp() + interval '11 minutes' AS clamped FROM ok_console.native_onboarding_requests WHERE id = $1`, [near.id])
    expect(bounds).toEqual({ bounded: true, clamped: true })
  })

  it('constraints: Local requests and profiles carry no enrollment; the code window is bounded', async () => {
    await expect(store.start(record({ binding: 'Local' }), actor)).rejects.toThrow()
    await expect(store.start(record({ windowSeconds: 7200 }), actor)).rejects.toThrow()
    await expect(store.start(record({ binding: 'Local', enrollmentId: null }), actor)).resolves.toMatchObject({ binding: 'Local' })
  })
})
