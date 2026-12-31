import { randomUUID } from 'node:crypto'
import { pgConnect, pgQuery } from '../security/pgFailure.mjs'

// UAM-1 (ADR-Platform-052, migrations 033 and 034): the federated user directory, Console resource access grants (a
// cluster, or '*' for all clusters including later ones) and per-user options. Every change and its audit row commit
// together; every query is bound to this Console's environment and tenant.
const GRANT_COLUMNS = `id, method, provider_id, subject_id, cluster_id, namespace_scope, namespaces, level, state,
  created_by, created_at, revoked_by, revoked_at`
const USER_COLUMNS = 'id, provider_id, subject_id, display_name, email, state, first_sign_in_at, last_sign_in_at'
const OPTION_COLUMNS = 'method, provider_id, subject_id, see_all_clusters, updated_by, updated_at'
// Migration 035: the move of a subjects.json entry to Console management (absent before 035).
const MOVED_COLUMNS = 'moved_at, moved_by'
export const ALL_CLUSTERS = '*'

async function transaction(pool, fn) {
  if (typeof pool.connect !== 'function') return fn(pool)
  const client = await pgConnect(pool)
  let failure
  const contained = (error) => { failure ??= error }
  client.on?.('error', contained)
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    failure ??= error
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    if (!failure) client.removeListener?.('error', contained)
    client.release(failure)
  }
}

// The identity of the database this Console is connected to (migration 033, console_access_fence). Components a managed
// service restricts are null and not compared.
const CURRENT_IDENTITY = `SELECT (SELECT oid FROM pg_database WHERE datname = current_database())::text AS database_oid,
  'ok_console.console_access_grants'::regclass::oid::text AS grants_oid`
const CURRENT_CONTROL = `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
  substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8) AS timeline`
const FENCE_COMPONENTS = { system_identifier: 'instance', timeline: 'timeline', database_oid: 'database', grants_oid: 'schema' }

async function currentIdentity(db, { transaction = false } = {}) {
  const { rows: [identity] } = await pgQuery(db, CURRENT_IDENTITY)
  let control = { system_identifier: null, timeline: null }
  // Inside a transaction a refused call (a managed service may restrict these functions) would abort it: a savepoint
  // keeps Resume and Move working there.
  if (transaction) await pgQuery(db, 'SAVEPOINT console_access_control')
  try {
    control = (await pgQuery(db, CURRENT_CONTROL)).rows[0] ?? control
    if (transaction) await pgQuery(db, 'RELEASE SAVEPOINT console_access_control')
  } catch {
    // Restricted: not compared.
    if (transaction) await pgQuery(db, 'ROLLBACK TO SAVEPOINT console_access_control')
  }
  return { ...control, ...identity }
}

/** Compares the recorded database identity with the current one; returns the names of the components that differ. */
export function fenceDifferences(recorded, current) {
  if (!recorded) return ['missing']
  return Object.entries(FENCE_COMPONENTS)
    .filter(([key]) => recorded[key] != null && current[key] != null && String(recorded[key]) !== String(current[key]))
    .map(([, name]) => name)
}

export function createConsoleAccessStore(pool, { environmentId, tenantId, uuid = randomUUID }) {
  const audit = async (db, row, { actorId, action, correlationId }) => {
    const result = await pgQuery(db, `INSERT INTO ok_console.console_access_audit (grant_id, environment_id, tenant_id, actor_id, action,
        method, provider_id, subject_id, cluster_id, namespace_scope, namespaces, level, correlation_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], $12, $13)`,
    [row.id, environmentId, tenantId, actorId, action, row.method, row.provider_id, row.subject_id, row.cluster_id,
      row.namespace_scope, row.namespaces, row.level, correlationId ?? null])
    if (result.rowCount !== 1) throw new Error('The Console access audit could not be written.')
  }

  return {
    /**
     * Records a verified federated sign-in: creates the directory entry with no access on first sign-in, otherwise
     * Only pass email verified by the provider. Both timestamps must come from the same
     * statement, so an older writer refreshing last_sign_in_at invalidates verification.
     * Refreshes the display fields and the last sign-in time. Returns the entry (its state decides admission).
     */
    async recordSignIn({ providerId, subjectId, displayName, email = null }) {
      const { rows: [row] } = await pgQuery(pool, `INSERT INTO ok_console.federated_users
          (id, environment_id, tenant_id, provider_id, subject_id, display_name, email, last_sign_in_at, email_verified_at)
        VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, statement_timestamp(),
                CASE WHEN $7::text IS NOT NULL THEN statement_timestamp() END)
        ON CONFLICT (environment_id, tenant_id, provider_id, subject_id)
        DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email,
                      last_sign_in_at = EXCLUDED.last_sign_in_at, email_verified_at = EXCLUDED.email_verified_at
        RETURNING ${USER_COLUMNS}`, [uuid(), environmentId, tenantId, providerId, subjectId, displayName, email])
      return row
    },

    async federatedUsers({ limit = 2000 } = {}) {
      const { rows } = await pgQuery(pool, `SELECT ${USER_COLUMNS},
          CASE WHEN email_verified_at = last_sign_in_at THEN email END AS verified_email
        FROM ok_console.federated_users
        WHERE environment_id = $1 AND tenant_id = $2 ORDER BY lower(display_name), id LIMIT $3`, [environmentId, tenantId, limit])
      return rows
    },

    /** UAM-3a: one directory entry by its immutable ID (the `oidc-user-<id>` Console identity). */
    async federatedUserById(id) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(id))) return undefined
      const { rows: [row] } = await pgQuery(pool, `SELECT ${USER_COLUMNS} FROM ok_console.federated_users
        WHERE environment_id = $1 AND tenant_id = $2 AND id = $3::uuid`, [environmentId, tenantId, id])
      return row
    },

    async federatedUser({ providerId, subjectId }) {
      const { rows: [row] } = await pgQuery(pool, `SELECT ${USER_COLUMNS} FROM ok_console.federated_users
        WHERE environment_id = $1 AND tenant_id = $2 AND provider_id = $3 AND subject_id = $4`, [environmentId, tenantId, providerId, subjectId])
      return row
    },

    /** Active grants of one user, read for every authorization decision (no cache: a revoke applies on the next request). */
    async activeFor({ providerId, subjectId }) {
      const { rows } = await pgQuery(pool, `SELECT ${GRANT_COLUMNS} FROM ok_console.console_access_grants
        WHERE environment_id = $1 AND tenant_id = $2 AND provider_id = $3 AND subject_id = $4 AND state = 'Active'
        ORDER BY cluster_id LIMIT 500`, [environmentId, tenantId, providerId, subjectId])
      return rows
    },

    async list({ limit = 2000 } = {}) {
      const { rows } = await pgQuery(pool, `SELECT ${GRANT_COLUMNS} FROM ok_console.console_access_grants
        WHERE environment_id = $1 AND tenant_id = $2 ORDER BY (state = 'Revoked'), created_at DESC, id LIMIT $3`, [environmentId, tenantId, limit])
      return rows
    },

    /**
     * Grants one user access to one or more clusters in one transaction. An active grant of the same user and cluster is
     * superseded (revoked) first, so the latest assignment wins and both changes are audited. `authorize(db)` rechecks
     * the actor inside the transaction.
     */
    async grant({ method, providerId, subjectId, clusterIds, namespaceScope, namespaces, level }, { actorId, correlationId, authorize }) {
      return transaction(pool, async (db) => {
        if (authorize && await authorize(db) !== true) throw Object.assign(new Error('actor'), { status: 403, code: 'ACCESS_ACTOR_REFUSED' })
        const created = []
        for (const clusterId of clusterIds) {
          const { rows: previous } = await pgQuery(db, `UPDATE ok_console.console_access_grants SET state = 'Revoked', revoked_at = clock_timestamp(),
              revoked_by = $6 WHERE environment_id = $1 AND tenant_id = $2 AND provider_id = $3 AND subject_id = $4 AND cluster_id = $5
              AND state = 'Active' RETURNING ${GRANT_COLUMNS}`, [environmentId, tenantId, providerId, subjectId, clusterId, actorId])
          for (const row of previous) await audit(db, row, { actorId, action: 'Superseded', correlationId })
          const { rows: [row] } = await pgQuery(db, `INSERT INTO ok_console.console_access_grants (id, environment_id, tenant_id, method,
              provider_id, subject_id, cluster_id, namespace_scope, namespaces, level, created_by)
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11) RETURNING ${GRANT_COLUMNS}`,
          [uuid(), environmentId, tenantId, method, providerId, subjectId, clusterId, namespaceScope, namespaces, level, actorId])
          await audit(db, row, { actorId, action: 'Granted', correlationId })
          created.push(row)
        }
        return created
      })
    },

    /**
     * Whether this database is still the one Console access was recorded in. A restore, point-in-time recovery, failover
     * to another timeline or a copy into another instance, database or schema differs: Console access is paused.
     */
    async fence() {
      const current = await currentIdentity(pool)
      const { rows: [recorded] } = await pgQuery(pool, `SELECT system_identifier, timeline, database_oid::text AS database_oid,
          grants_oid::text AS grants_oid, recorded_by, recorded_at FROM ok_console.console_access_fence WHERE singleton`)
      const differences = fenceDifferences(recorded, current)
      return { paused: differences.length > 0, differences, recordedAt: recorded?.recorded_at ?? null, recordedBy: recorded?.recorded_by ?? null }
    },

    /** A Super Admin resumes Console access on this database after reviewing the grants; audited as 'Resumed'. */
    async resume({ actorId, correlationId, authorize }) {
      return transaction(pool, async (db) => {
        if (authorize && await authorize(db) !== true) throw Object.assign(new Error('actor'), { status: 403, code: 'ACCESS_ACTOR_REFUSED' })
        const current = await currentIdentity(db, { transaction: true })
        const { rowCount } = await pgQuery(db, `UPDATE ok_console.console_access_fence SET system_identifier = $1, timeline = $2,
            database_oid = $3::oid, grants_oid = $4::oid, recorded_by = $5, recorded_at = clock_timestamp() WHERE singleton`,
        [current.system_identifier, current.timeline, current.database_oid, current.grants_oid, actorId])
        if (rowCount !== 1) throw new Error('The Console access fence is missing.')
        const result = await pgQuery(db, `INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, correlation_id)
          VALUES ($1, $2, $3, 'Resumed', $4)`, [environmentId, tenantId, actorId, correlationId ?? null])
        if (result.rowCount !== 1) throw new Error('The Console access audit could not be written.')
        return true
      })
    },

    /** Per-user options of one user (migration 034), read for every gated request; undefined when never set. */
    async optionsFor({ providerId, subjectId }) {
      const { rows: [row] } = await pgQuery(pool, `SELECT ${OPTION_COLUMNS} FROM ok_console.console_access_options
        WHERE environment_id = $1 AND tenant_id = $2 AND provider_id = $3 AND subject_id = $4`, [environmentId, tenantId, providerId, subjectId])
      return row
    },

    async listOptions({ limit = 2000 } = {}) {
      const query = (columns) => pgQuery(pool, `SELECT ${columns} FROM ok_console.console_access_options
        WHERE environment_id = $1 AND tenant_id = $2 ORDER BY provider_id, subject_id LIMIT $3`, [environmentId, tenantId, limit])
      // Before migration 035 the move columns do not exist: options still list, with no move recorded.
      try { return (await query(`${OPTION_COLUMNS}, ${MOVED_COLUMNS}`)).rows } catch (error) {
        if (error?.code !== '42703') throw error
        return (await query(OPTION_COLUMNS)).rows
      }
    },

    /**
     * UAM-1 M6: records the move of a subjects.json entry to Console management. In one transaction: the actor recheck,
     * Console access not paused, at least one active grant (held FOR SHARE, so a concurrent removal waits), See all
     * clusters on when the entry carries visibility.all (audited as a change), the first move kept, and a 'Moved' audit.
     * Changes no grant. The caller has checked the entry itself (permissions, tenant, Native Access).
     */
    async move({ method, providerId, subjectId, seeAllClusters }, { actorId, correlationId, authorize }) {
      return transaction(pool, async (db) => {
        if (authorize && await authorize(db) !== true) throw Object.assign(new Error('actor'), { status: 403, code: 'ACCESS_ACTOR_REFUSED' })
        const { rows: [recorded] } = await pgQuery(db, `SELECT system_identifier, timeline, database_oid::text AS database_oid,
            grants_oid::text AS grants_oid FROM ok_console.console_access_fence WHERE singleton FOR SHARE`)
        if (fenceDifferences(recorded, await currentIdentity(db, { transaction: true })).length) throw Object.assign(new Error('paused'), { status: 409, code: 'ACCESS_PAUSED' })
        const { rowCount } = await pgQuery(db, `SELECT 1 FROM ok_console.console_access_grants WHERE environment_id = $1 AND tenant_id = $2
            AND provider_id = $3 AND subject_id = $4 AND state = 'Active' FOR SHARE`, [environmentId, tenantId, providerId, subjectId])
        if (!rowCount) throw Object.assign(new Error('no access'), { status: 409, code: 'MOVE_NO_CONSOLE_ACCESS' })
        const write = async (action) => {
          const result = await pgQuery(db, `INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method,
              provider_id, subject_id, correlation_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [environmentId, tenantId, actorId, action, method, providerId, subjectId, correlationId ?? null])
          if (result.rowCount !== 1) throw new Error('The Console access audit could not be written.')
        }
        const { rows: [before] } = await pgQuery(db, `SELECT see_all_clusters FROM ok_console.console_access_options WHERE environment_id = $1
            AND tenant_id = $2 AND provider_id = $3 AND subject_id = $4 FOR UPDATE`, [environmentId, tenantId, providerId, subjectId])
        await pgQuery(db, `INSERT INTO ok_console.console_access_options AS current (environment_id, tenant_id, method, provider_id, subject_id,
            see_all_clusters, updated_by, moved_at, moved_by) VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), $7)
          ON CONFLICT (environment_id, tenant_id, provider_id, subject_id) DO UPDATE
            SET see_all_clusters = current.see_all_clusters OR EXCLUDED.see_all_clusters, updated_by = EXCLUDED.updated_by,
              updated_at = clock_timestamp(), moved_at = COALESCE(current.moved_at, EXCLUDED.moved_at),
              moved_by = COALESCE(current.moved_by, EXCLUDED.moved_by)`,
        [environmentId, tenantId, method, providerId, subjectId, seeAllClusters === true, actorId])
        if (seeAllClusters === true && before?.see_all_clusters !== true) await write('SeeAllClustersOn')
        await write('Moved')
        return true
      })
    },

    /** Switches See all clusters for one user. A change that alters nothing writes nothing; a real change is audited. */
    async setSeeAllClusters({ method, providerId, subjectId, enabled }, { actorId, correlationId, authorize }) {
      return transaction(pool, async (db) => {
        if (authorize && await authorize(db) !== true) throw Object.assign(new Error('actor'), { status: 403, code: 'ACCESS_ACTOR_REFUSED' })
        const { rows: [row] } = await pgQuery(db, `INSERT INTO ok_console.console_access_options AS current (environment_id, tenant_id, method,
            provider_id, subject_id, see_all_clusters, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (environment_id, tenant_id, provider_id, subject_id) DO UPDATE
            SET see_all_clusters = EXCLUDED.see_all_clusters, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp()
            WHERE current.see_all_clusters IS DISTINCT FROM EXCLUDED.see_all_clusters
          RETURNING ${OPTION_COLUMNS}`, [environmentId, tenantId, method, providerId, subjectId, enabled === true, actorId])
        if (!row) return false
        const result = await pgQuery(db, `INSERT INTO ok_console.console_access_audit (environment_id, tenant_id, actor_id, action, method,
            provider_id, subject_id, correlation_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [environmentId, tenantId, actorId, enabled === true ? 'SeeAllClustersOn' : 'SeeAllClustersOff', method, providerId, subjectId, correlationId ?? null])
        if (result.rowCount !== 1) throw new Error('The Console access audit could not be written.')
        return true
      })
    },

    /** Revokes one active grant. Revoked is final (migration 033 trigger). Returns undefined when nothing was active. */
    async revoke(id, { actorId, correlationId, authorize }) {
      return transaction(pool, async (db) => {
        if (authorize && await authorize(db) !== true) throw Object.assign(new Error('actor'), { status: 403, code: 'ACCESS_ACTOR_REFUSED' })
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.console_access_grants SET state = 'Revoked', revoked_at = clock_timestamp(),
            revoked_by = $4 WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3 AND state = 'Active' RETURNING ${GRANT_COLUMNS}`,
        [id, environmentId, tenantId, actorId])
        if (row) await audit(db, row, { actorId, action: 'Revoked', correlationId })
        return row
      })
    },
  }
}
