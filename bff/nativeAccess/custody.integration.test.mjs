// @vitest-environment node
// OK-269 Q3: sealed issuer custody (025) on real PostgreSQL under the okdev least-privilege runtime grants, in its own
// disposable database (created and dropped here).
import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIssuerCustody, custodyKeyOf } from './custody.mjs'
import { SessionEnvelopeCodec } from '../security/envelope.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const directory = new URL('../security/postgres/', import.meta.url)
const key = () => randomBytes(32).toString('base64')
const profile = (cluster, saUid, generation = 'a'.repeat(64)) => ({
  clusterUid: randomUUID(), apiServer: `https://${cluster}.invalid:6443`, apiCa: 'Y2E=',
  nativeIssuer: { clusterId: `cluster-${cluster}`, routeId: `route-${cluster}`, enrollmentId: '00000000-0000-4000-8000-000000000001',
    tenantId: 'operators', serviceAccount: { name: 'console-issuer', uid: saUid }, generation } })
const now = () => Math.floor(Date.now() / 1000)

suite('sealed issuer custody on PostgreSQL (025)', () => {
  let admin, runtime, maintenance, keys, custody
  const database = `issuer_custody_${randomBytes(6).toString('hex')}`
  beforeAll(async () => {
    maintenance = new pg.Client({ connectionString: url })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(url)
    isolated.pathname = `/${database}`
    admin = new pg.Pool({ connectionString: isolated.toString(), max: 2 })
    const files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    for (let pass = 0; pass < 2; pass++) for (const file of files) await admin.query(await readFile(new URL(file, directory), 'utf8'))
    // The okdev runtime grant for 025 (scripts/dev/okdev.sh, deploy/helm/openkubes-console/files/runtime-roles.sql).
    await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okcustody_runtime') THEN CREATE ROLE okcustody_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
      END $$;
      GRANT USAGE ON SCHEMA ok_console TO okcustody_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.native_issuer_custody TO okcustody_runtime;`)
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'okcustody_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 4 })
    keys = { 'session-key-1': key() }
    custody = createIssuerCustody({ pool: runtime, keys, primaryKeyId: 'session-key-1', environmentId: 'dev', tenantId: 'operators' })
  }, 60000)
  beforeEach(async () => { await admin.query('TRUNCATE ok_console.native_issuer_custody') })
  afterAll(async () => {
    await runtime?.end()
    await admin?.end()
    await maintenance?.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {})
    await maintenance?.end()
  })

  it('stores only a sealed token, returns it to the same issuer, and never to another cluster or tenant', async () => {
    const p = profile('a', randomUUID())
    const token = `header.${randomBytes(24).toString('base64url')}.signature`
    expect(await custody.save(p, token, { exp: now() + 3600 })).toBe(true)
    const { rows: [row] } = await admin.query('SELECT * FROM ok_console.native_issuer_custody')
    expect(JSON.stringify(row)).not.toContain(token.split('.')[1])
    expect(row.sealed).toMatch(/^c1\./)
    expect(await custody.load(p)).toBe(token)
    expect(await custody.load(profile('b', p.nativeIssuer.serviceAccount.uid))).toBeUndefined()
    const otherTenant = createIssuerCustody({ pool: runtime, keys, primaryKeyId: 'session-key-1', environmentId: 'dev', tenantId: 'tenant-b' })
    expect(await otherTenant.load(p)).toBeUndefined()
  })

  it('replaces atomically only with a later-expiring token, or for a new issuer identity', async () => {
    const saUid = randomUUID()
    const p = profile('a', saUid)
    await custody.save(p, 'h.newer.s', { exp: now() + 3600 })
    await custody.save(p, 'h.older.s', { exp: now() + 1800 })
    expect(await custody.load(p)).toBe('h.newer.s')
    // Concurrent saves from two replicas: the later expiry wins whatever the order.
    await Promise.all([custody.save(p, 'h.first.s', { exp: now() + 3700 }), custody.save(p, 'h.latest.s', { exp: now() + 3800 })])
    expect(await custody.load(p)).toBe('h.latest.s')
    // A replaced profile (new generation) is a new identity: it replaces the row, and the old identity reads nothing.
    const replaced = profile('a', saUid, 'b'.repeat(64))
    await custody.save(replaced, 'h.replaced.s', { exp: now() + 600 })
    expect(await custody.load(replaced)).toBe('h.replaced.s')
    expect(await custody.load(p)).toBeUndefined()
    expect((await admin.query('SELECT count(*)::int AS n FROM ok_console.native_issuer_custody')).rows[0].n).toBe(1)
  })

  it('reads nothing for an expired row, a moved ciphertext or an unavailable key, and forgets one identity only', async () => {
    const a = profile('a', randomUUID())
    const b = profile('b', randomUUID())
    await custody.save(a, 'h.a.s', { exp: now() + 3600 })
    await custody.save(b, 'h.b.s', { exp: now() + 3600 })
    // Moved ciphertext: the AAD binds it to its row.
    await admin.query(`UPDATE ok_console.native_issuer_custody SET sealed = (SELECT sealed FROM ok_console.native_issuer_custody WHERE cluster_id = 'cluster-a')
      WHERE cluster_id = 'cluster-b'`)
    expect(await custody.load(b)).toBeUndefined()
    // Unavailable key (rotated away): nothing, never an error.
    const rotated = createIssuerCustody({ pool: runtime, keys: { 'session-key-2': key() }, primaryKeyId: 'session-key-2', environmentId: 'dev', tenantId: 'operators' })
    expect(await rotated.load(a)).toBeUndefined()
    // Key separation: the session envelope codec with the same key cannot open it, and the derived key differs.
    const { rows: [row] } = await admin.query(`SELECT key_id, sealed FROM ok_console.native_issuer_custody WHERE cluster_id = 'cluster-a'`)
    expect(() => new SessionEnvelopeCodec({ primaryKeyId: 'session-key-1', keys }).decrypt({ keyId: row.key_id, ciphertext: row.sealed.replace(/^c1/, 'v1') })).toThrow()
    expect(custodyKeyOf(Buffer.from(keys['session-key-1'], 'base64')).equals(Buffer.from(keys['session-key-1'], 'base64'))).toBe(false)
    // Expired.
    await admin.query(`UPDATE ok_console.native_issuer_custody SET expires_at = clock_timestamp() - interval '1 second' WHERE cluster_id = 'cluster-a'`)
    expect(await custody.load(a)).toBeUndefined()
    // Readiness can still tell an expired token from a missing one (never the token itself).
    expect(await custody.expired(a)).toBe(true)
    expect(await custody.expired(b)).toBe(false)
    await custody.forget(b)
    expect((await admin.query('SELECT cluster_id FROM ok_console.native_issuer_custody')).rows).toEqual([{ cluster_id: 'cluster-a' }])
  })
})
