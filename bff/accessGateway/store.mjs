import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { pgConnect, pgQuery } from '../security/pgFailure.mjs'
import { CREDENTIAL_COLUMNS, CREDENTIAL_LABEL, CREDENTIAL_LIST_LIMIT, DEFAULT_MAX_ACTIVE_CREDENTIALS, credentialView } from './credentials.mjs'

const durableWal = "current_setting('fsync') = 'on' AND current_setting('synchronous_commit') IN ('on', 'remote_apply')"

const digest = value => createHash('sha256').update(value).digest('hex')

const eventValues = (profile, { requestId, grant, operation, outcome, status, upstreamAuditId }) => [
  requestId, grant?.grantId ?? null, profile.installationId, profile.environmentId, profile.tenantId,
  profile.clusterUid, profile.enrollmentId, profile.revision, grant ? profile.username : null,
  operation ?? 'unclassified', outcome, status ?? null, upstreamAuditId ?? null,
]
const auditColumns = `INSERT INTO ok_console.local_gateway_audit (
  request_id, grant_id, installation_id, environment_id, tenant_id, cluster_uid, enrollment_id,
  profile_revision, username, operation, outcome, http_status, upstream_audit_id, grant_expires_at
)`

// OK-261: fallback lifetime when no installation policy row exists. The policy (migration 014) applies to new
// credentials only; existing credentials keep the expiry they were issued with.
export const DEFAULT_CREDENTIAL_DAYS = 30

// One transaction on one connection. A caller that passes a bare query interface (tests) already runs in one.
async function transaction(pool, fn) {
  if (typeof pool.connect !== 'function') return fn(pool)
  const client = await pgConnect(pool)
  let failure
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    failure = error
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release(failure) }
}

export function createLocalGatewayStore(pool, profile, { requireDurableAudit = false, lifetimeDays = DEFAULT_CREDENTIAL_DAYS } = {}) {
  if (!Number.isInteger(lifetimeDays) || lifetimeDays < 1 || lifetimeDays > 3650) throw new Error('Invalid Local credential lifetime.')
  // Revocation and its audit commit together or not at all. Without durable audit nothing changes and the caller
  // reports a storage failure (503), distinct from a missing grant (0 rows, 404).
  const revokeAudited = (accountId, requestId, operation, where, args) => transaction(pool, async (db) => {
    await pgQuery(db, `SELECT pg_advisory_xact_lock(hashtextextended('ok-local-gateway-issue:' || $1, 0))`, [accountId])
    if (requireDurableAudit) {
      const { rows: [wal] } = await pgQuery(db, `SELECT (${durableWal}) AS durable`)
      if (wal?.durable !== true) throw new Error('A durable gateway audit record could not be written.')
    }
    const revoked = await pgQuery(db, `UPDATE ok_console.local_gateway_credentials SET revoked_at = clock_timestamp(), revoke_reason = 'Revoked'
      WHERE ${where} RETURNING grant_id, revision`, args)
    for (const row of revoked.rows) {
      const audited = await pgQuery(db, `${auditColumns} SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'revoked',204,NULL,NULL`,
        [requestId, row.grant_id, profile.installationId, profile.environmentId, profile.tenantId, profile.clusterUid,
          profile.enrollmentId, row.revision, profile.username, operation])
      if (audited.rowCount !== 1) throw new Error('A durable gateway audit record could not be written.')
    }
    return revoked.rowCount
  })
  return {
    // Issuance requires a valid Local browser session; the credential itself is independent of that session.
    // OK-262: earlier credentials stay valid. The installation caps active credentials per account and access profile;
    // at the cap nothing is issued and { capped, limit } is returned, so the user revokes one first.
    async issue(context, requestId, { label } = {}) {
      if (label !== undefined && (typeof label !== 'string' || !CREDENTIAL_LABEL.test(label))) throw new Error('Invalid credential label.')
      const token = 'okg_v1_' + randomBytes(32).toString('base64url')
      const grantId = randomUUID()
      const sessionDigest = context.sessionId.slice('sha256:'.length)
      const accountId = context.subject.subjectId
      const values = eventValues(profile, { requestId, grant: { grantId }, operation: 'issue', outcome: 'issued', status: 200 })
      return transaction(pool, async (db) => {
        // Serializes concurrent downloads of one account so the cap cannot be exceeded; released at commit.
        await pgQuery(db, `SELECT pg_advisory_xact_lock(hashtextextended('ok-local-gateway-issue:' || $1, 0))`, [accountId])
        const { rows: [capacity] } = await pgQuery(db, `
          SELECT (SELECT count(*)::int FROM ok_console.local_gateway_credentials WHERE kind = 'gateway' AND account_id = $1::uuid AND revision = $2
              AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())) AS active,
            COALESCE((SELECT max_active_credentials FROM ok_console.local_credential_policy WHERE singleton), $3::int) AS limit`,
        [accountId, profile.revision, DEFAULT_MAX_ACTIVE_CREDENTIALS])
        if (capacity.active >= capacity.limit) return { capped: true, limit: capacity.limit }
        // One statement makes the credential and its audit atomic.
        const result = await pgQuery(db, `
        WITH grant_row AS (
          INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision, issued_at, expires_at, label)
          -- The installation policy applies at issuance only; NULL lifetime means "Never expires".
          SELECT $2, $14, $18::uuid, $8, issued.at, CASE
              WHEN policy.singleton IS NULL THEN issued.at + make_interval(days => $21)
              WHEN policy.lifetime_days IS NULL THEN NULL
              ELSE issued.at + make_interval(days => policy.lifetime_days) END, $22
          FROM ok_console.sessions CROSS JOIN (SELECT clock_timestamp() AS at) AS issued
            LEFT JOIN ok_console.local_credential_policy AS policy ON policy.singleton
          WHERE session_digest = $15 AND deployment_epoch = $16 AND authorization_revision = $17
            AND authentication_method = 'Local' AND revoked_at IS NULL
            AND LEAST(absolute_expires_at, idle_expires_at) > clock_timestamp()
            AND (NOT $20 OR (${durableWal}))
            AND EXISTS (SELECT 1 FROM ok_console.cluster_enrollments WHERE intent_id = $7 AND cluster_uid = $6
              AND environment_id = $4 AND tenant_id = $5 AND route_id = $19 AND connection_method = 'Outbound'
              AND activated_at IS NOT NULL AND revoked_at IS NULL)
          RETURNING grant_id, expires_at
        ), audited AS (
          ${auditColumns} SELECT $1,grant_id,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,expires_at FROM grant_row
          RETURNING 1
        )
        -- The runtime may only INSERT audit rows, so the expiry is read from the credential row.
        SELECT expires_at FROM grant_row WHERE EXISTS (SELECT 1 FROM audited)
      `, [...values, digest(token), sessionDigest, context.deploymentEpoch, context.authorizationRevision,
          accountId, profile.routeId, requireDurableAudit, lifetimeDays, label ?? null])
        return result.rowCount === 1 ? { token, expiresAt: result.rows[0].expires_at } : null
      })
    },
    // OK-262: records the last use at most once a minute. Best effort: it never decides authorization.
    async touch(grantId) {
      await pgQuery(pool, `UPDATE ok_console.local_gateway_credentials SET last_used_at = clock_timestamp()
        WHERE grant_id = $1 AND (last_used_at IS NULL OR last_used_at < clock_timestamp() - interval '1 minute')`, [grantId])
    },
    async find(token) {
      const result = await pgQuery(pool, `
        SELECT grant_id, account_id FROM ok_console.local_gateway_credentials
        WHERE kind = 'gateway' AND token_digest = $1 AND revision = $2 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `, [digest(token), profile.revision])
      return result.rows[0]
    },
    // Account disablement revokes access at the next request; no session is consulted.
    async accountEnabled(accountId) {
      const result = await pgQuery(pool, `SELECT a.enabled FROM ok_identity.accounts a
        JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE a.id = $1`, [accountId])
      return result.rows[0]?.enabled === true
    },
    // Explicit revocation of every active credential of the account, across all access-profile revisions, so a
    // credential cannot regain eligibility if an earlier profile is restored. Serialized with issuance.
    async revoke(accountId, requestId) {
      return revokeAudited(accountId, requestId, 'revoke', `kind = 'gateway' AND account_id = $1::uuid AND revoked_at IS NULL`, [accountId])
    },
    // OK-214 S1: the account's credentials as metadata (never the token or its digest), newest first.
    async list(accountId) {
      const result = await pgQuery(pool, `SELECT ${CREDENTIAL_COLUMNS} FROM ok_console.local_gateway_credentials
        WHERE account_id = $1::uuid ORDER BY issued_at DESC, grant_id LIMIT ${CREDENTIAL_LIST_LIMIT}`, [accountId])
      return result.rows.map(row => credentialView(row, { revision: profile.revision }))
    },
    // Revokes one active credential of the account; its siblings stay valid.
    async revokeGrant(accountId, grantId, requestId) {
      return revokeAudited(accountId, requestId, 'revoke-one', `kind = 'gateway' AND account_id = $1::uuid AND grant_id = $2::uuid AND revoked_at IS NULL`, [accountId, grantId])
    },
    async audit(event) {
      const result = await pgQuery(pool, `${auditColumns} SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NULL
        WHERE NOT $14 OR (${durableWal})`, [...eventValues(profile, event), requireDurableAudit])
      if (result.rowCount !== 1) throw new Error('A durable gateway audit record could not be written.')
    },
    async ready() {
      const { rows } = await pgQuery(pool, `SELECT
        has_table_privilege('ok_console.local_gateway_credentials', 'SELECT')
        AND has_table_privilege('ok_console.local_gateway_credentials', 'INSERT')
        AND has_table_privilege('ok_console.local_gateway_credentials', 'UPDATE')
        AND has_table_privilege('ok_identity.accounts', 'SELECT')
        AND has_table_privilege('ok_console.local_credential_policy', 'SELECT')
        AND has_table_privilege('ok_console.local_gateway_audit', 'INSERT')
        AND (NOT $1 OR (
          ${durableWal}
          AND EXISTS (SELECT 1 FROM pg_class WHERE oid = 'ok_console.local_gateway_audit'::regclass
            AND relpersistence = 'p' AND NOT pg_has_role(relowner, 'MEMBER'))
          AND NOT has_table_privilege('ok_console.local_gateway_audit', 'SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          AND NOT has_any_column_privilege('ok_console.local_gateway_audit', 'SELECT, UPDATE, REFERENCES')
        )) AS allowed`, [requireDurableAudit])
      return rows[0]?.allowed === true
    },
  }
}
