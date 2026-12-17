import { randomUUID } from 'node:crypto'

export const createEnrollmentStore = (pool) => ({
  async begin({ routeId, subjectId, method, revision, environmentId, tenantId }) {
    const result = await pool.query(`
      INSERT INTO ok_console.cluster_enrollments AS enrolled
        (route_id, intent_id, subject_id, authorization_revision, environment_id, tenant_id, expires_at, authentication_method)
      VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '10 minutes', $7)
      ON CONFLICT (environment_id, tenant_id, route_id) DO UPDATE SET
        intent_id = EXCLUDED.intent_id, subject_id = EXCLUDED.subject_id,
        authorization_revision = EXCLUDED.authorization_revision, environment_id = EXCLUDED.environment_id,
        tenant_id = EXCLUDED.tenant_id, created_at = clock_timestamp(), expires_at = EXCLUDED.expires_at,
        cluster_uid = NULL, server_certificate = NULL, activated_at = NULL, revoked_at = NULL, authentication_method = EXCLUDED.authentication_method
      WHERE enrolled.environment_id = EXCLUDED.environment_id AND enrolled.tenant_id = EXCLUDED.tenant_id
        AND (enrolled.revoked_at IS NOT NULL OR (enrolled.activated_at IS NULL AND enrolled.expires_at <= clock_timestamp()))
      RETURNING intent_id, expires_at`, [routeId, randomUUID(), subjectId, revision, environmentId, tenantId, method])
    return result.rows[0]
  },
  async pending(intentId) {
    const result = await pool.query(`SELECT * FROM ok_console.cluster_enrollments WHERE intent_id = $1
      AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [intentId])
    return result.rows[0]
  },
  async bind(intentId, clusterUid, certificate) {
    try {
      const result = await pool.query(`UPDATE ok_console.cluster_enrollments SET cluster_uid = $2, server_certificate = $3
        WHERE intent_id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
          AND (cluster_uid IS NULL OR (cluster_uid = $2 AND server_certificate = $3))`, [intentId, clusterUid, certificate])
      return result.rowCount === 1
    } catch (error) {
      if (error.code === '23505') return false
      throw error
    }
  },
  async eligible({ environmentId, tenantIds }) {
    const result = await pool.query(`SELECT * FROM ok_console.cluster_enrollments WHERE environment_id = $1
      AND tenant_id = ANY($2::text[]) AND cluster_uid IS NOT NULL AND revoked_at IS NULL
      AND (activated_at IS NOT NULL OR expires_at > clock_timestamp()) ORDER BY route_id`, [environmentId, tenantIds])
    return result.rows
  },
  async activate(intentId) {
    const result = await pool.query(`UPDATE ok_console.cluster_enrollments SET activated_at = COALESCE(activated_at, clock_timestamp())
      WHERE intent_id = $1 AND cluster_uid IS NOT NULL AND revoked_at IS NULL
        AND (activated_at IS NOT NULL OR expires_at > clock_timestamp())`, [intentId])
    return result.rowCount === 1
  },
  async revoke({ routeId, environmentId, tenantId }) {
    const result = await pool.query(`UPDATE ok_console.cluster_enrollments SET revoked_at = clock_timestamp()
      WHERE route_id = $1 AND environment_id = $2 AND tenant_id = $3 AND revoked_at IS NULL`, [routeId, environmentId, tenantId])
    return result.rowCount === 1
  },
})
