import { randomUUID } from 'node:crypto'
import { pgConnect, pgQuery } from '../security/pgFailure.mjs'

// UAM-1 M1 (ADR-Platform-052, migration 033): the federated user directory and Console resource access grants. Every
// change and its audit row commit together; every query is bound to this Console's environment and tenant.
const GRANT_COLUMNS = `id, method, provider_id, subject_id, cluster_id, namespace_scope, namespaces, level, state,
  created_by, created_at, revoked_by, revoked_at`
const USER_COLUMNS = 'id, provider_id, subject_id, display_name, email, state, first_sign_in_at, last_sign_in_at'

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
     * refreshes the display fields and the last sign-in time. Returns the entry (its state decides admission).
     */
    async recordSignIn({ providerId, subjectId, displayName, email = null }) {
      const { rows: [row] } = await pgQuery(pool, `INSERT INTO ok_console.federated_users
          (id, environment_id, tenant_id, provider_id, subject_id, display_name, email)
        VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (environment_id, tenant_id, provider_id, subject_id)
        DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email, last_sign_in_at = clock_timestamp()
        RETURNING ${USER_COLUMNS}`, [uuid(), environmentId, tenantId, providerId, subjectId, displayName, email])
      return row
    },

    async federatedUsers({ limit = 2000 } = {}) {
      const { rows } = await pgQuery(pool, `SELECT ${USER_COLUMNS} FROM ok_console.federated_users
        WHERE environment_id = $1 AND tenant_id = $2 ORDER BY lower(display_name), id LIMIT $3`, [environmentId, tenantId, limit])
      return rows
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
