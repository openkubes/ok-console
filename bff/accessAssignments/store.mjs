import { pgConnect, pgQuery } from '../security/pgFailure.mjs'

// ADR-046 amendment (GitOps optional, I2a; final access model): Console-owned access assignment records (migrations 022,
// 024). Every change and its audit row commit together. Every query is bound to the Console's own environment and tenant.
const COLUMNS = `id, environment_id, tenant_id, cluster_id, method, identity_id, scope, namespace, preset, service_account, binding_name,
  service_account_uid, owner, state, target_status, created_by, created_at, updated_at, revoked_at, revision,
  provider_id, issuer, subject_id, revocation_requested_at, revocation_requested_by`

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

export class AssignmentConflict extends Error {
  constructor(code) { super('The access assignment conflicts with an existing record.'); this.code = code }
}

export function createAssignmentStore(pool, { environmentId, tenantId }) {
  const audit = async (db, row, { actorId, action, correlationId }) => {
    // UAM-3a: the revocation request has its own append-only table (036), so that 024's replayed action list holds.
    if (action === 'RevocationRequested') {
      const requested = await pgQuery(db, `INSERT INTO ok_console.access_assignment_revocation_audit (assignment_id, environment_id, tenant_id,
          actor_id, action, owner, cluster_id, namespace, scope, method, identity_id, preset, state, correlation_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [row.id, row.environment_id, row.tenant_id, actorId, action, row.owner, row.cluster_id, row.namespace, row.scope ?? 'Namespace', row.method,
        row.identity_id, row.preset, row.state, correlationId])
      if (requested.rowCount !== 1) throw new Error('The access assignment audit could not be written.')
      return
    }
    const result = await pgQuery(db, `INSERT INTO ok_console.access_assignment_audit (assignment_id, environment_id, tenant_id, actor_id,
        action, owner, cluster_id, namespace, method, identity_id, preset, state, target_status, correlation_id, scope)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)`,
    [row.id, row.environment_id, row.tenant_id, actorId, action, row.owner, row.cluster_id, row.namespace, row.method, row.identity_id,
      row.preset, row.state, JSON.stringify(row.target_status ?? {}), correlationId, row.scope ?? 'Namespace'])
    if (result.rowCount !== 1) throw new Error('The access assignment audit could not be written.')
  }

  return {
    async localAccountEnabled(accountId) {
      const { rows: [row] } = await pgQuery(pool, `SELECT a.enabled FROM ok_identity.accounts a
        JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE a.id = $1::uuid`, [accountId])
      return row?.enabled === true
    },

    async list({ limit = 500 } = {}) {
      const { rows } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments
        WHERE environment_id = $1 AND tenant_id = $2 ORDER BY (state = 'Revoked'), created_at DESC, id LIMIT $3`, [environmentId, tenantId, limit])
      return rows
    },

    async get(id) {
      const { rows: [row] } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments
        WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3`, [id, environmentId, tenantId])
      return row
    },

    /** Applied records only: the effective Console-owned assignments of this scope. */
    async applied() {
      const { rows } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments
        WHERE environment_id = $1 AND tenant_id = $2 AND state = 'Applied' LIMIT 5000`, [environmentId, tenantId])
      return rows
    },

    /** Every record of one cluster (all states): the reconcile attributes Console objects to this installation's records. */
    async forCluster(clusterId) {
      const { rows } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments
        WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 ORDER BY created_at, id LIMIT 5000`, [environmentId, tenantId, clusterId])
      return rows
    },

    /** Live (not Revoked) records of one identity on one cluster: the ServiceAccount they share. */
    async live({ clusterId, method, identityId }) {
      const { rows } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments WHERE environment_id = $1 AND tenant_id = $2
        AND cluster_id = $3 AND method = $4 AND identity_id = $5 AND state <> 'Revoked' ORDER BY created_at, id`,
      [environmentId, tenantId, clusterId, method, identityId])
      return rows
    },

    /**
     * UAM-3a: live subject-bound records of one identity provider subject on one cluster, whatever Console identity they
     * were created under (a subjects.json identity before a move to Console management, or the directory entry), so a
     * new assignment reuses their identity and ServiceAccount (one kubeconfig per person and cluster).
     */
    async liveBySubject({ clusterId, providerId, issuer, subjectId }) {
      const { rows } = await pgQuery(pool, `SELECT ${COLUMNS} FROM ok_console.access_assignments WHERE environment_id = $1 AND tenant_id = $2
        AND cluster_id = $3 AND method = 'OIDC' AND provider_id = $4 AND issuer = $5 AND subject_id = $6 AND state <> 'Revoked'
        ORDER BY created_at, id`, [environmentId, tenantId, clusterId, providerId, issuer, subjectId])
      return rows
    },

    /**
     * Journal Pending records (one per namespace, or one all-namespaces record) of one identity on one cluster before any
     * Kubernetes write, all or none. `actorCurrent(db)` rechecks the actor's Super Admin row in this transaction (row
     * lock), so a concurrent demotion or deactivation is serialized with the journal. A scope that already has a live
     * record of this identity refuses the whole request (the live unique index is the final guard).
     */
    async start(records, { actorId, correlationId, actorCurrent }) {
      const list = Array.isArray(records) ? records : [records]
      return transaction(pool, async (db) => {
        if (!await actorCurrent(db)) throw new AssignmentConflict('ACTOR_CHANGED')
        const [first] = list
        // Serialize creates for the same identity and cluster.
        await pgQuery(db, `SELECT pg_advisory_xact_lock(hashtextextended('ok-access-assignment:' || $1, 0))`,
          [JSON.stringify([environmentId, tenantId, first.cluster_id, first.method, first.identity_id])])
        const { rows: live } = await pgQuery(db, `SELECT COALESCE(namespace, '*') AS scope_key FROM ok_console.access_assignments
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND method = $4 AND identity_id = $5 AND state <> 'Revoked'`,
        [environmentId, tenantId, first.cluster_id, first.method, first.identity_id])
        const taken = new Set(live.map(row => row.scope_key))
        if (list.some(record => taken.has(record.namespace ?? '*'))) throw new AssignmentConflict('ALREADY_ASSIGNED')
        // UAM-3a (independent qualification B1): one identity's live records on a cluster belong to one person. Another
        // subject among them means the identity was pointed at someone else: refuse. Records from before 1.4.0 (no
        // subject) are bound to this person now, set once and audited, so they never follow a re-pointed entry later.
        const subject = first.method === 'OIDC' ? first.subject : undefined
        const { rows: subjects } = await pgQuery(db, `SELECT DISTINCT provider_id, issuer, subject_id FROM ok_console.access_assignments
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND method = $4 AND identity_id = $5 AND state <> 'Revoked'
            AND subject_id IS NOT NULL`, [environmentId, tenantId, first.cluster_id, first.method, first.identity_id])
        if (subjects.some(row => !subject || row.provider_id !== subject.providerId || row.issuer !== subject.issuer || row.subject_id !== subject.subjectId)) {
          throw new AssignmentConflict('IDENTITY_REASSIGNED')
        }
        if (subject) {
          const { rows: adopted } = await pgQuery(db, `UPDATE ok_console.access_assignments SET provider_id = $6, issuer = $7, subject_id = $8,
              updated_at = clock_timestamp(), revision = revision + 1
            WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND method = $4 AND identity_id = $5 AND state <> 'Revoked'
              AND subject_id IS NULL RETURNING ${COLUMNS}`,
          [environmentId, tenantId, first.cluster_id, first.method, first.identity_id, subject.providerId, subject.issuer, subject.subjectId])
          for (const row of adopted) await audit(db, row, { actorId, action: 'AssignmentReconciled', correlationId })
        }
        const inserted = []
        for (const record of list) {
          // UAM-3a (036): an OIDC record carries the identity provider's immutable subject (provider, issuer, subject).
          const subject = record.method === 'OIDC' ? record.subject : undefined
          const { rows: [row] } = await pgQuery(db, `INSERT INTO ok_console.access_assignments (id, environment_id, tenant_id, cluster_id, method,
              identity_id, scope, namespace, preset, service_account, binding_name, owner, state, created_by, provider_id, issuer, subject_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'console', 'Pending', $12, $13, $14, $15) RETURNING ${COLUMNS}`,
          [record.id, environmentId, tenantId, record.cluster_id, record.method, record.identity_id, record.scope ?? 'Namespace',
            record.namespace ?? null, record.preset, record.service_account, record.binding_name ?? null, actorId,
            subject?.providerId ?? null, subject?.issuer ?? null, subject?.subjectId ?? null])
          await audit(db, row, { actorId, action: 'AssignmentStarted', correlationId })
          inserted.push(row)
        }
        return Array.isArray(records) ? inserted : inserted[0]
      })
    },

    /**
     * Move a live record to its next state with its audit. Only from the listed states (a concurrent transition wins).
     * On Revoked with `serviceAccountDeleted` (the identity's last record on the cluster), the native kubeconfig
     * credentials minted for the deleted ServiceAccount are queued for anchor deletion (their tokens already died with
     * the ServiceAccount; the anchors are cleaned by the native reconciler). A shared ServiceAccount that stays keeps its
     * credentials: they keep the identity's remaining rights.
     */
    async transition(id, { from, to, serviceAccountUid = null, targetStatus, actorId, action, correlationId, clusterUid, serviceAccountDeleted = true }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.access_assignments SET state = $4,
            service_account_uid = COALESCE(service_account_uid, $5::uuid), target_status = $6::jsonb, updated_at = clock_timestamp(),
            revoked_at = CASE WHEN $4 = 'Revoked' THEN clock_timestamp() END, revision = revision + 1
          WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3 AND state = ANY($7::text[]) RETURNING ${COLUMNS}`,
        [id, environmentId, tenantId, to, serviceAccountUid, JSON.stringify(targetStatus ?? {}), from])
        if (!row) return undefined
        await audit(db, row, { actorId, action, correlationId })
        if (['Revoked', 'Failed'].includes(to) && serviceAccountDeleted && row.service_account_uid && clusterUid) {
          await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
              revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
            WHERE kind = 'native' AND cluster_uid = $1::uuid AND service_account_uid = $2::uuid AND native_state IN ('Starting', 'Issued')`,
          [clusterUid, row.service_account_uid])
        }
        return row
      })
    },

    /**
     * The reconcile's observed per-namespace status of an Applied record. Audited only when it changed.
     */
    async reconciled(id, { targetStatus, actorId, correlationId }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.access_assignments SET target_status = $4::jsonb, updated_at = clock_timestamp(),
            revision = revision + 1 WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3 AND state = 'Applied'
            AND target_status IS DISTINCT FROM $4::jsonb RETURNING ${COLUMNS}`,
        [id, environmentId, tenantId, JSON.stringify(targetStatus ?? {})])
        if (row) await audit(db, row, { actorId, action: 'AssignmentReconciled', correlationId })
        return row
      })
    },

    /**
     * OK-269 C: a leftover Console object of a record was removed by the reconcile (state unchanged); audited on the
     * record. A swept ServiceAccount's native kubeconfig credentials are queued for anchor cleanup.
     */
    async swept(id, { swept, serviceAccountUid = null, clusterUid, actorId, correlationId }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `SELECT ${COLUMNS} FROM ok_console.access_assignments
          WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3`, [id, environmentId, tenantId])
        if (!row) return undefined
        await audit(db, { ...row, target_status: { ...(row.target_status ?? {}), swept } }, { actorId, action: 'AssignmentReconciled', correlationId })
        if (serviceAccountUid && clusterUid) {
          await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
              revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
            WHERE kind = 'native' AND cluster_uid = $1::uuid AND service_account_uid = $2::uuid AND native_state IN ('Starting', 'Issued')`,
          [clusterUid, serviceAccountUid])
        }
        return row
      })
    },

    /**
     * UAM-3a (036): a durable removal request. The record leaves the effective set at once (R1 and kubeconfig issuance
     * read Applied records only), and, when its ServiceAccount goes with it, the identity's native kubeconfigs on the
     * cluster are queued for revocation. The Kubernetes objects may still exist: Revoked follows only once they are
     * observed absent. Requesting twice keeps the first request (time and actor).
     */
    async requestRevocation(id, { from = ['Pending', 'Applied', 'Failed'], actorId, correlationId, clusterUid, serviceAccountDeleted = true }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.access_assignments SET state = 'Revoking',
            revocation_requested_at = clock_timestamp(), revocation_requested_by = $4, updated_at = clock_timestamp(), revision = revision + 1
          WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3 AND state = ANY($5::text[]) RETURNING ${COLUMNS}`,
        [id, environmentId, tenantId, actorId, from])
        if (!row) return undefined
        await audit(db, row, { actorId, action: 'RevocationRequested', correlationId })
        if (serviceAccountDeleted && row.service_account_uid && clusterUid) {
          await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
              revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
            WHERE kind = 'native' AND cluster_uid = $1::uuid AND service_account_uid = $2::uuid AND native_state IN ('Starting', 'Issued')`,
          [clusterUid, row.service_account_uid])
        }
        return row
      })
    },

    /** A failed revocation attempt changes no state; it is audited with the observed per-target status. */
    async revocationFailed(id, { targetStatus, actorId, correlationId }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.access_assignments SET target_status = $4::jsonb, updated_at = clock_timestamp(),
            revision = revision + 1 WHERE id = $1::uuid AND environment_id = $2 AND tenant_id = $3 AND state <> 'Revoked' RETURNING ${COLUMNS}`,
        [id, environmentId, tenantId, JSON.stringify(targetStatus ?? {})])
        if (row) await audit(db, row, { actorId, action: 'RevocationFailed', correlationId })
        return row
      })
    },
  }
}
