// @vitest-environment node
import { readdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SessionEnvelopeCodec } from '../security/envelope.mjs'
import { PostgresSessionStore } from '../security/postgresSessionStore.mjs'
import { createPostgresSourceStore, SourceStoreError } from './sourcesStore.mjs'

// Migration 029 and the sealed source store on a real PostgreSQL (OK_CONSOLE_TEST_POSTGRES_URL, disposable database).
const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip
const scope = { environmentId: 'community-preview', tenantIds: ['tenant-platform'] }

suite('App Catalog sources on PostgreSQL', () => {
  let pool: pg.Pool
  let codec: SessionEnvelopeCodec
  let actor: Record<string, unknown>
  const installation = `test-${randomUUID()}`

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 4 })
    const directory = new URL('../security/postgres/', import.meta.url)
    for (const file of (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) {
      await pool.query(await readFile(new URL(file, directory), 'utf8'))
    }
    codec = new SessionEnvelopeCodec({ primaryKeyId: 'key-1', keys: { 'key-1': Buffer.alloc(32, 7) } })
    const sessions = new PostgresSessionStore({ allowedMethods: ['OIDC'], pool, codec, deploymentEpoch: 'test-epoch', authorizationRevisionValidator: async () => true })
    const issued = await sessions.create({ subject: { id: 'admin-1', providerId: 'idp', subjectId: 'admin-subject', displayName: 'Admin', method: 'OIDC', assurance: ['pwd', 'mfa'] },
      scope, permissions: ['platform.read', 'catalog.sources.manage'], authorizationRevision: 'r1' })
    const { decision, context } = await sessions.authorizeContext(issued.cookie, { permission: 'catalog.sources.manage', environmentId: scope.environmentId, tenantId: 'tenant-platform' })
    expect(decision.allowed).toBe(true)
    actor = context
  })
  afterAll(async () => {
    await pool?.query('DELETE FROM ok_console.catalog_sources WHERE installation=$1', [installation])
    await pool?.end()
  })

  it('seals the credential bound to installation, source and revision, and audits every change', async () => {
    const store = createPostgresSourceStore({ pool, codec, identity: null, installation })
    const added = await store.add(actor, 'corr-1', { name: 'platform', url: 'https://git.example.test/catalog.git', defaultRef: 'main', username: 'git', credential: 'read-value', ca: null })
    expect(added).toMatchObject({ name: 'platform', credentialConfigured: true })
    expect(JSON.stringify(added)).not.toContain('read-value')
    const { rows: [row] } = await pool.query('SELECT * FROM ok_console.catalog_sources WHERE id=$1', [added.id])
    expect(JSON.stringify(row)).not.toContain('read-value')
    expect((await store.get(added.id))?.credential).toBe('read-value')

    // Keeping the credential re-seals it to the new revision; removing it clears both columns.
    const changed = await store.update(actor, 'corr-2', added.id, added.revision, { name: 'platform', url: added.url, defaultRef: 'v1', username: 'git', credential: undefined, ca: undefined })
    expect((await store.get(added.id))?.credential).toBe('read-value')
    // A kept credential cannot move to another origin.
    await expect(store.update(actor, 'corr-x', added.id, changed.revision, { name: 'platform', url: 'https://other.example.test/catalog.git', defaultRef: 'v1', username: 'git', credential: undefined, ca: undefined }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_REQUIRED' })
    await expect(store.update(actor, 'corr-3', added.id, added.revision, { name: 'platform', url: added.url, defaultRef: 'v2', username: 'git' })).rejects.toMatchObject({ code: 'SOURCE_CHANGED' })

    // A sealed value copied from another row is refused.
    const other = await store.add(actor, 'corr-4', { name: 'other', url: 'https://git.example.test/other.git', defaultRef: 'main', username: 'git', credential: 'other-value', ca: null })
    const { rows: [sealed] } = await pool.query('SELECT key_id, ciphertext FROM ok_console.catalog_sources WHERE id=$1', [other.id])
    await pool.query('UPDATE ok_console.catalog_sources SET key_id=$2, ciphertext=$3 WHERE id=$1', [added.id, sealed.key_id, sealed.ciphertext])
    await expect(store.get(added.id)).rejects.toBeInstanceOf(SourceStoreError)

    await expect(store.add(actor, 'corr-5', { name: 'other', url: 'https://git.example.test/x.git', defaultRef: 'main', username: 'git', credential: null, ca: null })).rejects.toMatchObject({ code: 'SOURCE_NAME_TAKEN' })
    await store.remove(actor, 'corr-6', other.id, other.revision)
    expect((await store.list()).map(source => source.name)).toEqual(['platform'])
    const { rows: audit } = await pool.query('SELECT action, name, credential_changed, correlation_id, actor FROM ok_console.catalog_sources_audit WHERE installation=$1 ORDER BY changed_at', [installation])
    expect(audit.map(entry => [entry.action, entry.name, entry.credential_changed, entry.correlation_id])).toEqual([
      ['add', 'platform', true, 'corr-1'], ['change', 'platform', false, 'corr-2'], ['add', 'other', true, 'corr-4'], ['remove', 'other', true, 'corr-6']])
    expect(audit[0].actor).toMatch(/^[0-9a-f]{64}$/)
    expect(changed.defaultRef).toBe('v1')
  })

  it('refuses changes from an ended session', async () => {
    const store = createPostgresSourceStore({ pool, codec, identity: null, installation })
    await pool.query('UPDATE ok_console.sessions SET revoked_at=clock_timestamp() WHERE session_digest=$1', [String(actor.sessionId).slice(7)])
    await expect(store.add(actor, 'corr-7', { name: 'late', url: 'https://git.example.test/late.git', defaultRef: 'main', username: 'git', credential: null, ca: null }))
      .rejects.toMatchObject({ code: 'SESSION_ENDED' })
  })
})
