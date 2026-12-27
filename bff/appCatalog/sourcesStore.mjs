// Git sources of the App Catalog. Only a Super Admin changes them (catalog.sources.manage). The read credential is
// sealed with the session envelope codec and leaves the store only inside internal source objects for the connector;
// listings say only whether one is configured.
import { createHash, randomUUID } from 'node:crypto'

export const SOURCES_PERMISSION = 'catalog.sources.manage'
const KIND = 'catalog-source-credential/v1'

export class SourceStoreError extends Error {
  constructor(status, code) {
    super(code)
    this.name = 'SourceStoreError'
    this.status = status
    this.code = code
  }
}

// Defence in depth for the HTTP check: a kept credential may not move to another origin (scheme, host, port).
const keepsCredentialAcrossOrigins = (current, input, configured) =>
  input.credential === undefined && configured && new URL(current.url).origin !== new URL(input.url).origin

const actorDigest = (actor) => createHash('sha256').update(JSON.stringify([actor.subject.providerId, actor.subject.subjectId])).digest('hex')

// What every reader may see about a source.
const listing = (row) => ({ id: row.id, name: row.name, url: row.url, defaultRef: row.default_ref, username: row.username,
  credentialConfigured: row.key_id !== null && row.key_id !== undefined, caConfigured: Boolean(row.ca_pem), revision: row.revision,
  createdAt: new Date(row.created_at).toISOString(), changedAt: new Date(row.changed_at).toISOString() })

export function createPostgresSourceStore({ pool, codec, identity, installation }) {
  const seal = (id, revision, credential) => codec.encrypt({ kind: KIND, installation, sourceId: id, revision, credential })
  const open = (row) => {
    if (!row.key_id) return null
    const value = codec.decrypt({ keyId: row.key_id, ciphertext: row.ciphertext })
    // A sealed value is bound to its installation, source and revision: a copied row cannot be replayed elsewhere.
    if (value.kind !== KIND || value.installation !== installation || value.sourceId !== row.id || value.revision !== row.revision) {
      throw new SourceStoreError(503, 'CREDENTIAL_UNREADABLE')
    }
    return value.credential
  }
  const internal = (row) => ({ ...listing(row), credential: open(row), ca: row.ca_pem ?? null })

  async function list() {
    const { rows } = await pool.query('SELECT * FROM ok_console.catalog_sources WHERE installation=$1 ORDER BY name', [installation])
    return rows.map(listing)
  }
  async function get(id) {
    const { rows: [row] } = await pool.query('SELECT * FROM ok_console.catalog_sources WHERE installation=$1 AND id=$2', [installation, id])
    return row ? internal(row) : null
  }
  async function all() {
    const { rows } = await pool.query('SELECT * FROM ok_console.catalog_sources WHERE installation=$1 ORDER BY name', [installation])
    return rows.map(internal)
  }

  // One transaction per change: the Local Super Admin row and the session are locked and re-checked, as for the
  // other Super Admin settings; the change and its audit row commit together.
  async function change(actor, correlationId, work) {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      if (actor.subject.method === 'Local') await identity.actor(db, actor, SOURCES_PERMISSION)
      const locked = await db.query(`SELECT session_digest FROM ok_console.sessions
        WHERE session_digest=$1 AND deployment_epoch=$2 AND authorization_revision=$3 AND revoked_at IS NULL
          AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp() FOR SHARE`,
      [actor.sessionId.slice(7), actor.deploymentEpoch, actor.authorizationRevision])
      if (locked.rowCount !== 1) throw new SourceStoreError(401, 'SESSION_ENDED')
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['console-catalog-sources', installation])
      const { row, action, credentialChanged } = await work(db)
      await db.query(`INSERT INTO ok_console.catalog_sources_audit
        (revision,installation,source_id,actor,action,name,url,credential_changed,correlation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), installation, row.id, actorDigest(actor), action, row.name, row.url, credentialChanged, correlationId])
      await db.query('COMMIT')
      return listing(row)
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      if (error?.code === '23505') throw new SourceStoreError(409, 'SOURCE_NAME_TAKEN')
      throw error
    } finally { db.release() }
  }

  const add = (actor, correlationId, input) => change(actor, correlationId, async (db) => {
    const id = randomUUID()
    const revision = randomUUID()
    const sealed = input.credential ? seal(id, revision, input.credential) : null
    const { rows: [row] } = await db.query(`INSERT INTO ok_console.catalog_sources
      (id,installation,name,url,default_ref,username,ca_pem,key_id,ciphertext,revision) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [id, installation, input.name, input.url, input.defaultRef, input.username, input.ca ?? null, sealed?.keyId ?? null, sealed?.ciphertext ?? null, revision])
    return { row, action: 'add', credentialChanged: Boolean(sealed) }
  })

  // input.credential: undefined keeps the current one (re-sealed to the new revision), null removes it, text replaces it.
  const update = (actor, correlationId, id, expectedRevision, input) => change(actor, correlationId, async (db) => {
    const { rows: [current] } = await db.query('SELECT * FROM ok_console.catalog_sources WHERE installation=$1 AND id=$2 FOR UPDATE', [installation, id])
    if (!current) throw new SourceStoreError(404, 'SOURCE_NOT_FOUND')
    if (current.revision !== expectedRevision) throw new SourceStoreError(409, 'SOURCE_CHANGED')
    if (keepsCredentialAcrossOrigins(current, input, current.key_id !== null)) throw new SourceStoreError(400, 'CREDENTIAL_REQUIRED')
    const revision = randomUUID()
    const credential = input.credential === undefined ? open(current) : input.credential
    const sealed = credential ? seal(id, revision, credential) : null
    const { rows: [row] } = await db.query(`UPDATE ok_console.catalog_sources SET name=$3, url=$4, default_ref=$5, username=$6,
      ca_pem=$7, key_id=$8, ciphertext=$9, revision=$10, changed_at=clock_timestamp() WHERE installation=$1 AND id=$2 RETURNING *`,
    [installation, id, input.name, input.url, input.defaultRef, input.username, input.ca === undefined ? current.ca_pem : input.ca,
      sealed?.keyId ?? null, sealed?.ciphertext ?? null, revision])
    return { row, action: 'change', credentialChanged: input.credential !== undefined }
  })

  const remove = (actor, correlationId, id, expectedRevision) => change(actor, correlationId, async (db) => {
    const { rows: [row] } = await db.query('DELETE FROM ok_console.catalog_sources WHERE installation=$1 AND id=$2 AND revision=$3 RETURNING *',
      [installation, id, expectedRevision])
    if (!row) {
      const exists = await db.query('SELECT 1 FROM ok_console.catalog_sources WHERE installation=$1 AND id=$2', [installation, id])
      throw new SourceStoreError(exists.rowCount ? 409 : 404, exists.rowCount ? 'SOURCE_CHANGED' : 'SOURCE_NOT_FOUND')
    }
    return { row, action: 'remove', credentialChanged: row.key_id !== null }
  })

  return { list, get, all, add, update, remove }
}

// Process memory only: for the prototype runtime and tests. Nothing survives a restart; credentials stay in memory.
export function createMemorySourceStore() {
  const rows = new Map()
  const audit = []
  const internal = (row) => ({ ...listing(row), credential: row.credential ?? null, ca: row.ca_pem ?? null })
  const record = (actor, correlationId, row, action, credentialChanged) =>
    audit.push({ actor: actorDigest(actor), action, sourceId: row.id, name: row.name, credentialChanged, correlationId })
  const sorted = () => [...rows.values()].sort((a, b) => a.name.localeCompare(b.name))
  return {
    audit,
    list: async () => sorted().map(listing),
    all: async () => sorted().map(internal),
    get: async (id) => rows.has(id) ? internal(rows.get(id)) : null,
    add: async (actor, correlationId, input) => {
      if (sorted().some(row => row.name === input.name)) throw new SourceStoreError(409, 'SOURCE_NAME_TAKEN')
      const now = new Date()
      const row = { id: randomUUID(), name: input.name, url: input.url, default_ref: input.defaultRef, username: input.username,
        ca_pem: input.ca ?? null, credential: input.credential || null, key_id: input.credential ? 'memory' : null, revision: randomUUID(), created_at: now, changed_at: now }
      rows.set(row.id, row)
      record(actor, correlationId, row, 'add', Boolean(input.credential))
      return listing(row)
    },
    update: async (actor, correlationId, id, expectedRevision, input) => {
      const current = rows.get(id)
      if (!current) throw new SourceStoreError(404, 'SOURCE_NOT_FOUND')
      if (current.revision !== expectedRevision) throw new SourceStoreError(409, 'SOURCE_CHANGED')
      if (keepsCredentialAcrossOrigins(current, input, Boolean(current.credential))) throw new SourceStoreError(400, 'CREDENTIAL_REQUIRED')
      if (sorted().some(row => row.name === input.name && row.id !== id)) throw new SourceStoreError(409, 'SOURCE_NAME_TAKEN')
      const credential = input.credential === undefined ? current.credential : input.credential
      const row = { ...current, name: input.name, url: input.url, default_ref: input.defaultRef, username: input.username,
        ca_pem: input.ca === undefined ? current.ca_pem : input.ca, credential: credential || null, key_id: credential ? 'memory' : null,
        revision: randomUUID(), changed_at: new Date() }
      rows.set(id, row)
      record(actor, correlationId, row, 'change', input.credential !== undefined)
      return listing(row)
    },
    remove: async (actor, correlationId, id, expectedRevision) => {
      const current = rows.get(id)
      if (!current) throw new SourceStoreError(404, 'SOURCE_NOT_FOUND')
      if (current.revision !== expectedRevision) throw new SourceStoreError(409, 'SOURCE_CHANGED')
      rows.delete(id)
      record(actor, correlationId, current, 'remove', Boolean(current.credential))
      return listing(current)
    },
  }
}
