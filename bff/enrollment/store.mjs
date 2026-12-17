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
  async beginOutbound({ routeId, subjectId, method, revision, environmentId, tenantId }) {
    const fields = [routeId, randomUUID(), subjectId, revision, environmentId, tenantId, method]
    const result = await pool.query(`INSERT INTO ok_console.cluster_enrollments AS enrolled
      (route_id, intent_id, subject_id, authorization_revision, environment_id, tenant_id, expires_at, authentication_method, connection_method)
      VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '10 minutes', $7, 'Outbound')
      ON CONFLICT (environment_id, tenant_id, route_id) DO UPDATE SET
        intent_id=EXCLUDED.intent_id, subject_id=EXCLUDED.subject_id, authorization_revision=EXCLUDED.authorization_revision,
        authentication_method=EXCLUDED.authentication_method, expires_at=EXCLUDED.expires_at, created_at=clock_timestamp(),
        cluster_uid=NULL, server_certificate=NULL, peer_fingerprint=NULL, outbound_snapshot=NULL, outbound_observed_at=NULL,
        activated_at=NULL, revoked_at=NULL
      WHERE enrolled.connection_method='Outbound' AND
        (enrolled.revoked_at IS NOT NULL OR (enrolled.activated_at IS NULL AND enrolled.expires_at <= clock_timestamp()))
      RETURNING intent_id, expires_at`, fields)
    if (result.rows[0]) return result.rows[0]
    return (await pool.query(`SELECT intent_id, expires_at FROM ok_console.cluster_enrollments
      WHERE route_id=$1 AND environment_id=$2 AND tenant_id=$3 AND subject_id=$4 AND authorization_revision=$5
        AND authentication_method=$6 AND connection_method='Outbound' AND revoked_at IS NULL
        AND activated_at IS NULL AND expires_at > clock_timestamp()`, [routeId, environmentId, tenantId, subjectId, revision, method])).rows[0]
  },
  async outboundStatus({ environmentId, tenantIds }) {
    return (await pool.query(`SELECT route_id, expires_at, activated_at, outbound_observed_at,
      cluster_uid IS NOT NULL AS bound FROM ok_console.cluster_enrollments WHERE environment_id=$1 AND tenant_id=ANY($2::text[])
        AND connection_method='Outbound' AND revoked_at IS NULL ORDER BY route_id`, [environmentId, tenantIds])).rows
  },
  async bind(intentId, clusterUid, certificate, peerFingerprint) {
    try {
      if (peerFingerprint) {
        await pool.query(`UPDATE ok_console.cluster_enrollments AS expired SET revoked_at=clock_timestamp()
          FROM ok_console.cluster_enrollments AS requested
          WHERE requested.intent_id=$1 AND requested.connection_method='Outbound' AND requested.revoked_at IS NULL
            AND requested.expires_at > clock_timestamp() AND expired.environment_id=requested.environment_id
            AND expired.tenant_id=requested.tenant_id AND expired.cluster_uid=$2 AND expired.connection_method='Outbound'
            AND expired.revoked_at IS NULL AND expired.activated_at IS NULL AND expired.expires_at <= clock_timestamp()`, [intentId, clusterUid])
        const result = await pool.query(`UPDATE ok_console.cluster_enrollments
          SET cluster_uid=$2, server_certificate=$3, peer_fingerprint=$4
          WHERE intent_id=$1 AND connection_method='Outbound' AND revoked_at IS NULL AND expires_at > clock_timestamp()
            AND (cluster_uid IS NULL OR (cluster_uid=$2 AND peer_fingerprint=$4))`, [intentId, clusterUid, certificate, peerFingerprint])
        return result.rowCount === 1
      }
      const result = await pool.query(`UPDATE ok_console.cluster_enrollments SET cluster_uid = $2, server_certificate = $3
        WHERE intent_id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
          AND (cluster_uid IS NULL OR (cluster_uid = $2 AND server_certificate = $3))`, [intentId, clusterUid, certificate])
      return result.rowCount === 1
    } catch (error) {
      if (error.code === '23505') return false
      throw error
    }
  },
  async outboundPeer(fingerprint) {
    return (await pool.query(`SELECT intent_id, route_id, environment_id, tenant_id, cluster_uid, server_certificate
      FROM ok_console.cluster_enrollments WHERE connection_method='Outbound' AND peer_fingerprint=$1 AND revoked_at IS NULL
      AND (activated_at IS NOT NULL OR expires_at > clock_timestamp())`, [fingerprint])).rows[0]
  },
  async receiveOutbound(intentId, fingerprint, snapshot) {
    const result = await pool.query(`UPDATE ok_console.cluster_enrollments
      SET outbound_snapshot=$3, outbound_observed_at=$4, activated_at=COALESCE(activated_at, clock_timestamp())
      WHERE intent_id=$1 AND connection_method='Outbound' AND peer_fingerprint=$2 AND revoked_at IS NULL
        AND (activated_at IS NOT NULL OR expires_at > clock_timestamp())
        AND (outbound_observed_at IS NULL OR outbound_observed_at < $4)`, [intentId, fingerprint, snapshot, snapshot.observedAt])
    return result.rowCount === 1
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
  async revoke({ routeId, environmentId, tenantId }, outboundOnly = false) {
    if (outboundOnly) {
      const result = await pool.query(`UPDATE ok_console.cluster_enrollments
        SET revoked_at=clock_timestamp(), outbound_snapshot=NULL
        WHERE route_id=$1 AND environment_id=$2 AND tenant_id=$3 AND revoked_at IS NULL AND connection_method='Outbound'`,
      [routeId, environmentId, tenantId])
      return result.rowCount === 1
    }
    const result = await pool.query(`UPDATE ok_console.cluster_enrollments SET revoked_at = clock_timestamp()
      WHERE route_id = $1 AND environment_id = $2 AND tenant_id = $3 AND revoked_at IS NULL`, [routeId, environmentId, tenantId])
    return result.rowCount === 1
  },
})
