import { pgConnect, pgQuery } from '../security/pgFailure.mjs'
import { durableWal } from '../accessGateway/store.mjs'
import { CREDENTIAL_COLUMNS, CREDENTIAL_LIST_LIMIT, DEFAULT_MAX_ACTIVE_CREDENTIALS, credentialView } from '../accessGateway/credentials.mjs'

// ADR-046 amendment (two-role access): native grant journal in the existing credential and audit tables. Every
// mutation and its audit commit together under the account fence also taken by revoke-all and account deactivation.
// No bearer token or digest is ever stored.
const auditInsert = `INSERT INTO ok_console.local_gateway_audit (request_id, grant_id, installation_id, environment_id, tenant_id,
  cluster_uid, enrollment_id, profile_revision, username, operation, outcome, http_status, upstream_audit_id, grant_expires_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $13)`

export class DurableAuditUnavailable extends Error {
  constructor() { super('A durable native-access audit record could not be written.') }
}

// Native transactions hold the account, enrollment and session row locks. statement_timeout bounds each statement;
// this bounds the time between statements (a stalled or partitioned client), so the server ends the transaction and
// releases every lock. A stricter server setting is kept.
export const NATIVE_IDLE_IN_TRANSACTION_MS = 5000

async function transaction(pool, fn) {
  if (typeof pool.connect !== 'function') return fn(pool)
  const client = await pgConnect(pool)
  let failure
  // pg-pool listens for errors only on idle clients. A connection the server ends while checked out (the idle bound
  // below, a restart or failover) fails this transaction instead of escaping as an unhandled 'error' event.
  const contained = (error) => { failure ??= error }
  client.on?.('error', contained)
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('idle_in_transaction_session_timeout', LEAST(NULLIF(setting::bigint, 0), $1::bigint)::text, true)
      FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`, [NATIVE_IDLE_IN_TRANSACTION_MS])
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    failure ??= error
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    // A failed client is destroyed and keeps the listener for any late socket error; a healthy one returns clean.
    if (!failure) client.removeListener?.('error', contained)
    client.release(failure)
  }
}

// The issuing login may lock the enrollment row and an OIDC session row only through the 023 and 019 definer functions
// (023 supersedes 018 for issuance: it locks a Pull or an Outbound enrollment with its own pin).
// Native issuance stays off unless that login can execute both, each still runs as its definer with the pinned search
// path, neither owner is a superuser and PUBLIC can execute neither.
export const NATIVE_LOCK_FUNCTIONS = ['ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text)',
  'ok_console.native_lock_session(text)']
export async function nativeLocksReady(pool) {
  // IS TRUE per function: a NULL (for example a reset search path) counts as unsafe, never as absent from bool_and.
  const { rows: [row] } = await pgQuery(pool, `SELECT count(*) = cardinality($1::text[]) AND COALESCE(bool_and((has_function_privilege(p.oid, 'EXECUTE')
      AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND NOT o.rolsuper AND NOT o.rolbypassrls
      AND NOT has_function_privilege('public', p.oid, 'EXECUTE')) IS TRUE), false) AS ready
    FROM unnest($1::text[]) AS signature JOIN pg_proc p ON p.oid = to_regprocedure(signature) JOIN pg_roles o ON o.oid = p.proowner`,
  [NATIVE_LOCK_FUNCTIONS])
  return row?.ready === true
}

// Audit rows carry the Console's own environment and tenant: grants are only ever issued within that scope, and the
// audit must still be written after the enrollment row changed or was replaced.
export function createNativeStore(pool, { installationId, environmentId, tenantId, requireDurableAudit = false }) {
  // One lock order everywhere: the Local account row (if any), then the native account fence. Local deactivation and the
  // administrator revoke take the same two locks in the same order (row FOR UPDATE, then the fence).
  const fence = async (db, accountId) => {
    await pgQuery(db, `SELECT 1 FROM ok_identity.accounts WHERE id = $1::uuid FOR SHARE`, [accountId])
    await pgQuery(db, `SELECT pg_advisory_xact_lock(hashtextextended('ok-native-access:' || $1, 0))`, [accountId])
  }
  const durable = async (db) => {
    if (!requireDurableAudit) return
    const { rows: [wal] } = await pgQuery(db, `SELECT (${durableWal}) AS durable`)
    if (wal?.durable !== true) throw new DurableAuditUnavailable()
  }
  // `row` is a credential row (or the journal input with the same column names).
  const audit = async (db, row, { requestId, operation, outcome, status, expiresAt = null }) => {
    const result = await pgQuery(db, auditInsert, [requestId, row.grant_id, installationId, environmentId, tenantId,
      row.cluster_uid, row.enrollment_id, row.revision, `native:${row.service_account}`, operation, outcome, status, expiresAt])
    if (result.rowCount !== 1) throw new DurableAuditUnavailable()
  }
  const audited = (rows, requestId, operation, outcome, status) => async (db) => {
    for (const row of rows) await audit(db, row, { requestId, operation, outcome, status })
  }
  const NATIVE_COLUMNS = 'grant_id, account_id, route_id, cluster_uid, enrollment_id, revision, service_account, service_account_uid, anchor_name, anchor_uid, native_state'

  return {
    async accountEnabled(accountId) {
      const result = await pgQuery(pool, `SELECT a.enabled FROM ok_identity.accounts a
        JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE a.id = $1`, [accountId])
      return result.rows[0]?.enabled === true
    },

    // An enabled Local Super Admin (the owner-authorized administration mapping; rechecked under lock at issuance).
    async superAdmin(accountId) {
      const result = await pgQuery(pool, `SELECT a.enabled AND a.super_admin AS super_admin FROM ok_identity.accounts a
        JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE a.id = $1`, [accountId])
      return result.rows[0]?.super_admin === true
    },

    // Step 2: journal the grant (deterministic anchor name, state Starting) before any Kubernetes write.
    async journal(grant, requestId) {
      return transaction(pool, async (db) => {
        await fence(db, grant.account_id)
        await durable(db)
        const { rows: [capacity] } = await pgQuery(db, `
          SELECT (SELECT count(*)::int FROM ok_console.local_gateway_credentials WHERE kind = 'native' AND account_id = $1::uuid
              AND cluster_uid = $2::uuid AND native_state IN ('Starting', 'Issued') AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > clock_timestamp())) AS active,
            COALESCE((SELECT max_active_credentials FROM ok_console.local_credential_policy WHERE singleton), $3::int) AS limit`,
        [grant.account_id, grant.cluster_uid, DEFAULT_MAX_ACTIVE_CREDENTIALS])
        if (capacity.active >= capacity.limit) return { capped: true, limit: capacity.limit }
        // The grant records the Console's environment and tenant; row security and the scope trigger (020) keep it there.
        await pgQuery(db, `INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, issued_at, expires_at,
            route_id, cluster_uid, enrollment_id, service_account, service_account_uid, anchor_name, native_state, environment_id, tenant_id, binding)
          VALUES ($1, 'native', $2, $3, clock_timestamp(), clock_timestamp() + make_interval(secs => $4), $5, $6, $7, $8, $9, $10, 'Starting', $11, $12, $13)`,
        [grant.grant_id, grant.account_id, grant.revision, grant.lifetime_seconds, grant.route_id, grant.cluster_uid, grant.enrollment_id,
          grant.service_account, grant.service_account_uid, grant.anchor_name, environmentId, tenantId, grant.binding ?? 'Enrollment'])
        await audit(db, grant, { requestId, operation: 'native-journal', outcome: 'started', status: 202 })
        return { journaled: true }
      })
    },

    // Step 3: persist the anchor UID before minting. Recorded even if the grant was fenced meanwhile, so the reconciler
    // can delete the anchor by UID. Returns the grant's current state.
    async anchored(grantId, anchorUid) {
      const result = await pgQuery(pool, `UPDATE ok_console.local_gateway_credentials SET anchor_uid = $2
        WHERE grant_id = $1 AND kind = 'native' AND anchor_uid IS NULL RETURNING native_state`, [grantId, anchorUid])
      return result.rows[0]?.native_state
    },

    // Step 5: under the account fence, confirm the grant is still Starting and every mutable authorization still holds
    // (`authorized` locks and rechecks them in this transaction), then commit Issued with its audit before the bearer is
    // released. An intervening change cancels delivery.
    async issue(grantId, { requestId, expiresAt, authorized }) {
      return transaction(pool, async (db) => {
        const { rows: [row] } = await pgQuery(db, `SELECT ${NATIVE_COLUMNS}
          FROM ok_console.local_gateway_credentials c WHERE grant_id = $1 AND kind = 'native'`, [grantId])
        if (!row) return false
        await fence(db, row.account_id)
        await durable(db)
        const { rows: [current] } = await pgQuery(db, `SELECT native_state, revoked_at FROM ok_console.local_gateway_credentials
          WHERE grant_id = $1 FOR UPDATE`, [grantId])
        if (current.native_state !== 'Starting' || current.revoked_at !== null || !await authorized(db)) return false
        await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'Issued', expires_at = $2 WHERE grant_id = $1`,
          [grantId, expiresAt])
        await audit(db, row, { requestId, operation: 'native-issue', outcome: 'issued', status: 200, expiresAt })
        return true
      })
    },

    // Compensation and lost results: RevokePending (anchor UID known; the reconciler deletes it), Revoked (nothing was
    // created), or CleanupRequired (an administrator verifies the journaled name and deletes the anchor by UID).
    async settle(grantId, state, { requestId, reason }) {
      return transaction(pool, async (db) => {
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = $2,
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked'),
            revocation_confirmed_at = CASE WHEN $2 = 'Revoked' THEN clock_timestamp() END
          WHERE grant_id = $1 AND kind = 'native' AND native_state IN ('Starting', 'Issued', 'RevokePending')
          RETURNING ${NATIVE_COLUMNS}`, [grantId, state])
        await audited(rows, requestId, `native-${reason}`, state === 'Revoked' ? 'revoked' : state === 'CleanupRequired' ? 'cleanup-required' : 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // Self-service "Revoke kubeconfigs" (one cluster) and per-credential revoke: durable intent, fenced with issuance.
    async revoke(accountId, { clusterUid, grantId, requestId }) {
      return transaction(pool, async (db) => {
        await fence(db, accountId)
        await durable(db)
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
          WHERE kind = 'native' AND account_id = $1::uuid AND cluster_uid = $2::uuid AND native_state IN ('Starting', 'Issued')
            AND ($3::uuid IS NULL OR grant_id = $3::uuid)
          RETURNING ${NATIVE_COLUMNS}`, [accountId, clusterUid, grantId ?? null])
        await audited(rows, requestId, grantId ? 'native-revoke-one' : 'native-revoke', 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // Credentials of a cluster whose enrollment is no longer active (revoked, replaced or re-pinned), or whose profile
    // pins an enrollment that is no longer active: queue their revocation, so the original issuer deletes their anchors
    // before the route can be re-enrolled (020 guard). Each credential is checked against the enrollment it was issued
    // on (its own route and enrollment), Pull or Outbound alike. Audited per grant.
    async retire({ enrollmentId, clusterUid, requestId }) {
      return transaction(pool, async (db) => {
        await durable(db)
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials c SET native_state = 'RevokePending',
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
          WHERE kind = 'native' AND binding = 'Enrollment' AND cluster_uid = $2::uuid AND native_state IN ('Starting', 'Issued')
            AND (environment_id IS NULL OR environment_id = $3) AND (tenant_id IS NULL OR tenant_id = $4)
            AND (NOT EXISTS (SELECT 1 FROM ok_console.cluster_enrollments e WHERE e.route_id = c.route_id AND e.intent_id = c.enrollment_id
                AND e.cluster_uid = c.cluster_uid AND e.environment_id = $3 AND e.tenant_id = $4 AND e.revoked_at IS NULL)
              OR NOT EXISTS (SELECT 1 FROM ok_console.cluster_enrollments e WHERE e.intent_id = $1::uuid
                AND e.cluster_uid = $2::uuid AND e.environment_id = $3 AND e.tenant_id = $4 AND e.revoked_at IS NULL))
          RETURNING ${NATIVE_COLUMNS}`, [enrollmentId, clusterUid, environmentId, tenantId])
        await audited(rows, requestId, 'native-enrollment-withdrawn', 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // Local Cluster credentials (030) whose binding no longer holds: every live one when no enabled Local profile exists
    // (keepClusterUid null: the profile was removed or disabled), otherwise those issued for another Local Cluster UID (the
    // pin changed, or the hosting cluster was replaced and re-pinned). Queued like every other withdrawal: the issuer of
    // that cluster deletes the anchors when it can, and each token ends at its expiry in any case. Audited per grant.
    async retireLocal({ keepClusterUid, requestId }) {
      return transaction(pool, async (db) => {
        await durable(db)
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
          WHERE kind = 'native' AND binding = 'Local' AND native_state IN ('Starting', 'Issued')
            AND ($1::uuid IS NULL OR cluster_uid IS DISTINCT FROM $1::uuid)
            AND environment_id = $2 AND tenant_id = $3
          RETURNING ${NATIVE_COLUMNS}`, [keepClusterUid ?? null, environmentId, tenantId])
        await audited(rows, requestId, keepClusterUid ? 'native-local-uid-changed' : 'native-local-profile-withdrawn', 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // OK-269 Q1 follow-up: withdrawn full administration. Live credentials of the named ServiceAccount on one cluster
    // (except those of keepUid, the current ServiceAccount) are queued for revocation, so the reconciler deletes their
    // anchors and they no longer count toward the per-user limit. Audited per grant.
    async retireServiceAccount({ clusterUid, serviceAccount, keepUid, requestId }) {
      return transaction(pool, async (db) => {
        await durable(db)
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
          WHERE kind = 'native' AND cluster_uid = $1::uuid AND service_account = $2 AND native_state IN ('Starting', 'Issued')
            AND ($3::uuid IS NULL OR service_account_uid IS DISTINCT FROM $3::uuid)
            AND (environment_id IS NULL OR environment_id = $4) AND (tenant_id IS NULL OR tenant_id = $5)
          RETURNING ${NATIVE_COLUMNS}`, [clusterUid, serviceAccount, keepUid ?? null, environmentId, tenantId])
        await audited(rows, requestId, 'native-serviceaccount-withdrawn', 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // UAM-3a Disable Native Access (ADR-052 §16.6): every live credential on the cluster is queued for revocation.
    async retireCluster({ clusterUid, requestId }) {
      return transaction(pool, async (db) => {
        await durable(db)
        const { rows } = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending',
            revoked_at = COALESCE(revoked_at, clock_timestamp()), revoke_reason = COALESCE(revoke_reason, 'Revoked')
          WHERE kind = 'native' AND cluster_uid = $1::uuid AND native_state IN ('Starting', 'Issued')
            AND (environment_id IS NULL OR environment_id = $2) AND (tenant_id IS NULL OR tenant_id = $3)
          RETURNING ${NATIVE_COLUMNS}`, [clusterUid, environmentId, tenantId])
        await audited(rows, requestId, 'native-cluster-disabled', 'revoke-pending', 202)(db)
        return rows.length
      })
    },

    // Credentials on the cluster whose revocation is not confirmed (including CleanupRequired, which never is by itself).
    async unconfirmed(clusterUid) {
      const result = await pgQuery(pool, `SELECT count(*)::int AS open FROM ok_console.local_gateway_credentials
        WHERE kind = 'native' AND cluster_uid = $1::uuid AND native_state IN ('Starting', 'Issued', 'RevokePending', 'CleanupRequired')
          AND (environment_id IS NULL OR environment_id = $2) AND (tenant_id IS NULL OR tenant_id = $3)`, [clusterUid, environmentId, tenantId])
      return result.rows[0]?.open ?? 0
    },

    async list(accountId, clusterUid) {
      const result = await pgQuery(pool, `SELECT ${CREDENTIAL_COLUMNS} FROM ok_console.local_gateway_credentials
        WHERE kind = 'native' AND account_id = $1::uuid AND cluster_uid = $2::uuid ORDER BY issued_at DESC, grant_id LIMIT ${CREDENTIAL_LIST_LIMIT}`,
      [accountId, clusterUid])
      return result.rows.map(row => credentialView(row))
    },

    // Journal rows still Starting after the bound: the issuing request was interrupted.
    async interrupted(clusterUid, olderThanSeconds, limit = 50) {
      const result = await pgQuery(pool, `SELECT grant_id, anchor_uid FROM ok_console.local_gateway_credentials
        WHERE kind = 'native' AND cluster_uid = $1::uuid AND native_state = 'Starting'
          AND issued_at < clock_timestamp() - make_interval(secs => $2) ORDER BY issued_at, grant_id LIMIT $3`,
      [clusterUid, olderThanSeconds, limit])
      return result.rows
    },

    // Pending revocations for one cluster only; an unavailable cluster never blocks another's.
    async pending(clusterUid, limit = 50) {
      const result = await pgQuery(pool, `SELECT ${NATIVE_COLUMNS} FROM ok_console.local_gateway_credentials
        WHERE kind = 'native' AND cluster_uid = $1::uuid AND native_state = 'RevokePending' ORDER BY revoked_at, grant_id LIMIT $2`,
      [clusterUid, limit])
      return result.rows
    },
  }
}
