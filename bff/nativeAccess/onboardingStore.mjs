import { pgConnect, pgQuery } from '../security/pgFailure.mjs'

// UAM-3a (ADR-052 §16.3, §16.5): onboarding requests, Console-managed profiles and their append-only audit (037). Every
// change and its audit row commit together; every query is bound to this installation's environment and tenant. No
// token is ever stored here.
const PROFILE_COLUMNS = `id, environment_id, tenant_id, cluster_id, cluster_name, binding, route_id, cluster_uid, enrollment_id, api_server,
  api_ca, audience, issuer_sa_uid, writer_sa_uid, super_admin_sa_uid, generation, state, request_id, approved_by, approved_at,
  disable_requested_by, disable_requested_at, ended_at`
const REQUEST_COLUMNS = `id, environment_id, tenant_id, cluster_id, kind, binding, cluster_uid, enrollment_id, audience, super_admin_cluster_admin,
  state, created_by, created_at, expires_at, submitted_at, submission, refusal, decided_by, decided_at`

export class OnboardingConflict extends Error {
  constructor(code) { super('The onboarding request conflicts with the current state.'); this.code = code }
}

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

export function createOnboardingStore(pool, { environmentId, tenantId }) {
  const audit = async (db, { clusterId, requestId = null, profileId = null, action, detail = null, actorId, correlationId = null }) => {
    const result = await pgQuery(db, `INSERT INTO ok_console.native_onboarding_audit (environment_id, tenant_id, cluster_id, request_id, profile_id,
        action, detail, actor_id, correlation_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [environmentId, tenantId, clusterId, requestId, profileId, action, detail, actorId, correlationId])
    if (result.rowCount !== 1) throw new Error('The onboarding audit could not be written.')
  }
  // Requests past their window are expired (and audited) before any read or write that depends on them.
  const expire = async (db) => {
    const { rows } = await pgQuery(db, `UPDATE ok_console.native_onboarding_requests SET state = 'Expired', updated_at = clock_timestamp()
      WHERE environment_id = $1 AND tenant_id = $2 AND state IN ('Open', 'Submitted') AND expires_at <= clock_timestamp()
      RETURNING id, cluster_id`, [environmentId, tenantId])
    for (const row of rows) await audit(db, { clusterId: row.cluster_id, requestId: row.id, action: 'OnboardingExpired', actorId: 'system' })
    return rows
  }

  return {
    /** Active and DisablePending profiles: the Console-managed part of the live profile set. */
    async liveProfiles() {
      const { rows } = await pgQuery(pool, `SELECT ${PROFILE_COLUMNS} FROM ok_console.native_cluster_profiles
        WHERE environment_id = $1 AND tenant_id = $2 AND state IN ('Active', 'DisablePending') ORDER BY cluster_id`, [environmentId, tenantId])
      return rows
    },

    async profile(clusterId) {
      const { rows: [row] } = await pgQuery(pool, `SELECT ${PROFILE_COLUMNS} FROM ok_console.native_cluster_profiles
        WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND state IN ('Active', 'DisablePending')`, [environmentId, tenantId, clusterId])
      return row
    },

    /** The open or submitted request of each cluster (after expiring stale ones), for readiness and the panel. */
    async pending() {
      return transaction(pool, async (db) => {
        await expire(db)
        const { rows } = await pgQuery(db, `SELECT ${REQUEST_COLUMNS} FROM ok_console.native_onboarding_requests
          WHERE environment_id = $1 AND tenant_id = $2 AND state IN ('Open', 'Submitted') ORDER BY created_at`, [environmentId, tenantId])
        return rows
      })
    },

    async request(id) {
      const { rows: [row] } = await pgQuery(pool, `SELECT ${REQUEST_COLUMNS} FROM ok_console.native_onboarding_requests
        WHERE environment_id = $1 AND tenant_id = $2 AND id = $3::uuid`, [environmentId, tenantId, id])
      return row
    },

    /** A new single-use code for one cluster; refused while another request for it is open or submitted. */
    async start(record, { actorId, correlationId, actorCurrent }) {
      return transaction(pool, async (db) => {
        if (!await actorCurrent(db)) throw new OnboardingConflict('ACTOR_CHANGED')
        await expire(db)
        try {
          const { rows: [row] } = await pgQuery(db, `INSERT INTO ok_console.native_onboarding_requests (id, environment_id, tenant_id, cluster_id, kind,
              binding, cluster_uid, enrollment_id, audience, super_admin_cluster_admin, code_hash, state, created_by, expires_at)
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8::uuid, $9, $10, $11, 'Open', $12, clock_timestamp() + make_interval(secs => $13))
            RETURNING ${REQUEST_COLUMNS}`,
          [record.id, environmentId, tenantId, record.clusterId, record.kind, record.binding, record.clusterUid, record.enrollmentId ?? null,
            record.audience, record.superAdminClusterAdmin === true, record.codeHash, actorId, record.windowSeconds])
          await audit(db, { clusterId: row.cluster_id, requestId: row.id, action: 'OnboardingStarted', detail: record.kind.toLowerCase(), actorId, correlationId })
          return row
        } catch (error) {
          if (error?.code === '23505') throw new OnboardingConflict('ONBOARDING_PENDING')
          throw error
        }
      })
    },

    /**
     * Consumes a code: Open and unexpired → Submitted (with the verified, non-secret submission) or Refused (with the
     * reason). Returns the request as it was, or undefined for an unknown, used or expired code.
     */
    async consume(codeHash, verify) {
      return transaction(pool, async (db) => {
        await expire(db)
        const { rows: [row] } = await pgQuery(db, `SELECT ${REQUEST_COLUMNS} FROM ok_console.native_onboarding_requests
          WHERE environment_id = $1 AND tenant_id = $2 AND code_hash = $3 AND state = 'Open' FOR UPDATE`, [environmentId, tenantId, codeHash])
        if (!row) return undefined
        let outcome = await verify(row)
        // Independent qualification m2: a code that expired while its submission was verified is refused (recorded and
        // audited), never a failed transaction. Moving verification out of the transaction is a follow-up.
        const { rows: [{ late }] } = await pgQuery(db, 'SELECT clock_timestamp() >= $1::timestamptz AS late', [row.expires_at])
        if (late && !outcome.refusal) outcome = { refusal: 'code-expired' }
        if (outcome.refusal) {
          await pgQuery(db, `UPDATE ok_console.native_onboarding_requests SET state = 'Refused', refusal = $2, submitted_at = clock_timestamp(),
            updated_at = clock_timestamp() WHERE id = $1::uuid`, [row.id, outcome.refusal])
          await audit(db, { clusterId: row.cluster_id, requestId: row.id, action: 'SubmissionRefused', detail: outcome.refusal, actorId: 'cluster-owner' })
          return { row, refusal: outcome.refusal }
        }
        // The approval window: 30 minutes from the submission, never beyond what the bootstrap tokens allow, nor beyond
        // 60 minutes from the start (the 037 bound).
        const { rows: [updated] } = await pgQuery(db, `UPDATE ok_console.native_onboarding_requests SET state = 'Submitted', submission = $2::jsonb,
            submitted_at = clock_timestamp(),
            expires_at = LEAST(clock_timestamp() + interval '30 minutes', to_timestamp($3), created_at + interval '60 minutes'),
            updated_at = clock_timestamp()
          WHERE id = $1::uuid RETURNING ${REQUEST_COLUMNS}`, [row.id, JSON.stringify(outcome.submission), outcome.approveBy])
        await audit(db, { clusterId: row.cluster_id, requestId: row.id, action: 'SubmissionAccepted', actorId: 'cluster-owner' })
        return { row: updated }
      })
    },

    /**
     * Approval: the submitted request becomes Approved and its profile generation Active (the previous one Replaced),
     * atomically. `activate` runs inside the transaction after the checks (custody sealing); a failure rolls back.
     */
    async approve(id, profile, { actorId, correlationId, actorCurrent, activate }) {
      return transaction(pool, async (db) => {
        if (!await actorCurrent(db)) throw new OnboardingConflict('ACTOR_CHANGED')
        await expire(db)
        const { rows: [request] } = await pgQuery(db, `SELECT ${REQUEST_COLUMNS} FROM ok_console.native_onboarding_requests
          WHERE environment_id = $1 AND tenant_id = $2 AND id = $3::uuid AND state = 'Submitted' FOR UPDATE`, [environmentId, tenantId, id])
        if (!request) throw new OnboardingConflict('NOT_PENDING')
        const { rows: [previous] } = await pgQuery(db, `SELECT ${PROFILE_COLUMNS} FROM ok_console.native_cluster_profiles
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND state IN ('Active', 'DisablePending') FOR UPDATE`,
        [environmentId, tenantId, request.cluster_id])
        if (request.kind === 'Renew' ? previous?.state !== 'Active' : previous !== undefined) throw new OnboardingConflict('PROFILE_CHANGED')
        if (previous) {
          await pgQuery(db, `UPDATE ok_console.native_cluster_profiles SET state = 'Replaced', ended_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE id = $1::uuid`, [previous.id])
        }
        const { rows: [{ next }] } = await pgQuery(db, `SELECT COALESCE(max(generation), 0) + 1 AS next FROM ok_console.native_cluster_profiles
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3`, [environmentId, tenantId, request.cluster_id])
        const { rows: [created] } = await pgQuery(db, `INSERT INTO ok_console.native_cluster_profiles (id, environment_id, tenant_id, cluster_id, cluster_name,
            binding, route_id, cluster_uid, enrollment_id, api_server, api_ca, audience, issuer_sa_uid, writer_sa_uid, super_admin_sa_uid, generation,
            state, request_id, approved_by)
          VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9::uuid, $10, $11, $12, $13::uuid, $14::uuid, $15::uuid, $16, 'Active', $17::uuid, $18)
          RETURNING ${PROFILE_COLUMNS}`,
        [profile.id, environmentId, tenantId, request.cluster_id, profile.clusterName, request.binding, profile.routeId ?? null, request.cluster_uid,
          request.enrollment_id, profile.apiServer, profile.apiCa, request.audience, profile.issuerUid, profile.writerUid, profile.superAdminUid ?? null,
          Number(next), request.id, actorId])
        await pgQuery(db, `UPDATE ok_console.native_onboarding_requests SET state = 'Approved', decided_by = $2, decided_at = clock_timestamp(),
          updated_at = clock_timestamp() WHERE id = $1::uuid`, [request.id, actorId])
        await audit(db, { clusterId: request.cluster_id, requestId: request.id, profileId: created.id, action: 'OnboardingApproved',
          detail: previous ? 'renewal' : 'setup', actorId, correlationId })
        await activate(created, previous)
        return { request, profile: created, previous }
      })
    },

    async reject(id, { actorId, correlationId, actorCurrent }) {
      return transaction(pool, async (db) => {
        if (!await actorCurrent(db)) throw new OnboardingConflict('ACTOR_CHANGED')
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.native_onboarding_requests SET state = 'Rejected', decided_by = $4,
            decided_at = clock_timestamp(), submitted_at = COALESCE(submitted_at, clock_timestamp()), updated_at = clock_timestamp()
          WHERE environment_id = $1 AND tenant_id = $2 AND id = $3::uuid AND state IN ('Open', 'Submitted') RETURNING ${REQUEST_COLUMNS}`,
        [environmentId, tenantId, id, actorId])
        if (!row) throw new OnboardingConflict('NOT_PENDING')
        await audit(db, { clusterId: row.cluster_id, requestId: row.id, action: 'OnboardingRejected', actorId, correlationId })
        return row
      })
    },

    async approvalFailed(id, { clusterId, reason, actorId, correlationId }) {
      await audit(pool, { clusterId, requestId: id, action: 'ApprovalFailed', detail: reason, actorId, correlationId })
    },

    /** Disable: Active → DisablePending (issuance stops; removals continue), audited. */
    async requestDisable(clusterId, { actorId, correlationId, actorCurrent }) {
      return transaction(pool, async (db) => {
        if (!await actorCurrent(db)) throw new OnboardingConflict('ACTOR_CHANGED')
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.native_cluster_profiles SET state = 'DisablePending', disable_requested_by = $4,
            disable_requested_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND state = 'Active' RETURNING ${PROFILE_COLUMNS}`,
        [environmentId, tenantId, clusterId, actorId])
        if (!row) throw new OnboardingConflict('NOT_ACTIVE')
        await audit(db, { clusterId, profileId: row.id, action: 'DisableRequested', actorId, correlationId })
        return row
      })
    },

    /** DisablePending → Disabled, only once every removal on the cluster is confirmed (the caller's evidence). */
    async completeDisable(profileId, { clusterId }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `UPDATE ok_console.native_cluster_profiles SET state = 'Disabled', ended_at = clock_timestamp(),
            updated_at = clock_timestamp()
          WHERE environment_id = $1 AND tenant_id = $2 AND id = $3::uuid AND state = 'DisablePending' RETURNING ${PROFILE_COLUMNS}`,
        [environmentId, tenantId, profileId])
        if (row) await audit(db, { clusterId, profileId, action: 'ClusterDisabled', actorId: 'system' })
        return row
      })
    },
  }
}
