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
        cluster_uid = NULL, server_certificate = NULL, activated_at = NULL, revoked_at = NULL, inventory_retired=false, authentication_method = EXCLUDED.authentication_method
      WHERE enrolled.environment_id = EXCLUDED.environment_id AND enrolled.tenant_id = EXCLUDED.tenant_id
        AND enrolled.connection_method='Pull'
        AND (enrolled.revoked_at IS NOT NULL OR (enrolled.activated_at IS NULL AND enrolled.expires_at <= clock_timestamp()))
      RETURNING intent_id, expires_at`, [routeId, randomUUID(), subjectId, revision, environmentId, tenantId, method])
    return result.rows[0]
  },
  async pending(intentId) {
    const result = await pool.query(`SELECT * FROM ok_console.cluster_enrollments WHERE intent_id = $1
      AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [intentId])
    return result.rows[0]
  },
  async beginOutbound({ routeId, subjectId, method, revision, environmentId, tenantId, sessionId, pullRoute, primaryClusterUid }) {
    const fields = [routeId, randomUUID(), subjectId, revision, environmentId, tenantId, method, sessionId,
      pullRoute?.id ?? null, pullRoute?.expectedClusterUid ?? null, primaryClusterUid ?? null]
    try {
      const renewed = await pool.query(`UPDATE ok_console.cluster_enrollments
        SET intent_id=$2, subject_id=$3, authorization_revision=$4, authentication_method=$7,
            enrollment_session_id=$8, expires_at=clock_timestamp()+interval '10 minutes', created_at=clock_timestamp(),
            outbound_cluster_name=CASE WHEN connection_method='Pull' THEN $1 ELSE outbound_cluster_name END,
            cluster_uid=CASE WHEN connection_method='Pull' OR outbound_cluster_name IS NOT NULL THEN cluster_uid END,
            server_certificate=CASE WHEN connection_method='Pull' OR outbound_cluster_name IS NOT NULL THEN server_certificate END,
            inventory_retired=(connection_method='Pull' OR outbound_cluster_name IS NOT NULL),
            connection_method='Outbound', peer_fingerprint=NULL, outbound_snapshot=NULL, outbound_observed_at=NULL,
            terminal_grant_digest=NULL, terminal_grant_challenge=NULL, terminal_grant_uid=NULL,
            terminal_grant_peer=NULL, terminal_grant_expires_at=NULL, activated_at=NULL, revoked_at=NULL
        WHERE environment_id=$5 AND tenant_id=$6 AND (
          (connection_method='Pull' AND route_id=$9 AND inventory_retired AND revoked_at IS NOT NULL AND activated_at IS NOT NULL)
          OR (connection_method='Outbound' AND COALESCE(outbound_cluster_name,route_id)=$1
            AND ($9::text IS NULL OR (route_id=$9 AND outbound_cluster_name=$1))
            AND (revoked_at IS NOT NULL OR (activated_at IS NULL AND expires_at <= clock_timestamp())))
        ) AND ((connection_method='Outbound' AND outbound_cluster_name IS NULL) OR
          (cluster_uid IS NOT NULL AND ($10::uuid IS NULL OR cluster_uid=$10) AND cluster_uid IS DISTINCT FROM $11::uuid))
        RETURNING intent_id, expires_at`, fields)
      if (renewed.rows[0]) return renewed.rows[0]
      if (!pullRoute) {
        const inserted = await pool.query(`INSERT INTO ok_console.cluster_enrollments
          (route_id, intent_id, subject_id, authorization_revision, environment_id, tenant_id, expires_at, authentication_method, connection_method, enrollment_session_id)
          VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()+interval '10 minutes', $7, 'Outbound', $8)
          ON CONFLICT DO NOTHING RETURNING intent_id, expires_at`, fields.slice(0, 8))
        if (inserted.rows[0]) return inserted.rows[0]
      }
    } catch (error) {
      if (error.code === '23505') return undefined
      throw error
    }
    return (await pool.query(`SELECT intent_id, expires_at FROM ok_console.cluster_enrollments
      WHERE COALESCE(outbound_cluster_name,route_id)=$1 AND environment_id=$2 AND tenant_id=$3
        AND subject_id=$4 AND authorization_revision=$5 AND authentication_method=$6 AND enrollment_session_id=$7
        AND connection_method='Outbound' AND revoked_at IS NULL AND activated_at IS NULL AND expires_at > clock_timestamp()
        AND ($8::text IS NULL OR (route_id=$8 AND outbound_cluster_name=$1))
        AND (outbound_cluster_name IS NULL OR (($9::uuid IS NULL OR cluster_uid=$9) AND cluster_uid IS DISTINCT FROM $10::uuid))`,
    [routeId, environmentId, tenantId, subjectId, revision, method, sessionId, ...fields.slice(8)])).rows[0]
  },
  async outboundStatus({ environmentId, tenantIds }) {
    return (await pool.query(`SELECT COALESCE(outbound_cluster_name,route_id) AS route_id, expires_at, activated_at, outbound_observed_at,
      peer_fingerprint IS NOT NULL AS bound FROM ok_console.cluster_enrollments WHERE environment_id=$1 AND tenant_id=ANY($2::text[])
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
            AND expired.outbound_cluster_name IS NULL AND expired.revoked_at IS NULL
            AND expired.activated_at IS NULL AND expired.expires_at <= clock_timestamp()`, [intentId, clusterUid])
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
    return (await pool.query(`SELECT intent_id, route_id, outbound_cluster_name, environment_id, tenant_id, cluster_uid, server_certificate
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
  async revokedPullRoutes({ environmentId, tenantIds }) {
    return (await pool.query(`SELECT route_id, tenant_id, cluster_uid, outbound_cluster_name FROM ok_console.cluster_enrollments
      WHERE environment_id=$1 AND tenant_id=ANY($2::text[]) AND inventory_retired
        AND ((connection_method='Pull' AND revoked_at IS NOT NULL) OR outbound_cluster_name IS NOT NULL)`,
    [environmentId, tenantIds])).rows
  },
  async issueTerminalGrant({ intent, subjectId, method, revision, environmentId, tenantId, digest, challenge, clusterUid, peer, sessionId }) {
    const result = await pool.query(`UPDATE ok_console.cluster_enrollments
      SET terminal_grant_digest=$7, terminal_grant_challenge=$8, terminal_grant_uid=$9, terminal_grant_peer=$10,
          terminal_grant_expires_at=LEAST(expires_at,clock_timestamp()+interval '60 seconds')
      WHERE intent_id=$1 AND subject_id=$2 AND authentication_method=$3 AND authorization_revision=$4
        AND environment_id=$5 AND tenant_id=$6 AND connection_method='Outbound' AND revoked_at IS NULL
        AND enrollment_session_id=$11 AND activated_at IS NULL
        AND (cluster_uid IS NULL OR (cluster_uid=$9 AND (peer_fingerprint=$10 OR outbound_cluster_name IS NOT NULL AND peer_fingerprint IS NULL))) AND expires_at > clock_timestamp()
        AND (terminal_grant_expires_at IS NULL OR terminal_grant_expires_at <= clock_timestamp())`,
    [intent, subjectId, method, revision, environmentId, tenantId, digest, challenge, clusterUid, peer, sessionId])
    return result.rowCount === 1
  },
  async bindTerminalGrant({ intent, clusterUid, certificate, peer, digest, challenge }) {
    try {
      await pool.query(`UPDATE ok_console.cluster_enrollments AS old SET revoked_at=clock_timestamp()
        FROM ok_console.cluster_enrollments AS request
        WHERE request.intent_id=$1 AND request.connection_method='Outbound' AND request.revoked_at IS NULL
          AND request.terminal_grant_digest=$3 AND request.terminal_grant_challenge=$4
          AND request.terminal_grant_uid=$2 AND request.terminal_grant_peer=$5
          AND request.terminal_grant_expires_at > clock_timestamp()
          AND old.environment_id=request.environment_id AND old.tenant_id=request.tenant_id
          AND old.cluster_uid=$2 AND old.connection_method='Outbound' AND old.revoked_at IS NULL
          AND old.outbound_cluster_name IS NULL AND old.activated_at IS NULL AND old.expires_at <= clock_timestamp()`,
      [intent, clusterUid, digest, challenge, peer])
      const result = await pool.query(`UPDATE ok_console.cluster_enrollments
      SET cluster_uid=$2, server_certificate=$3, peer_fingerprint=$4,
          terminal_grant_digest=NULL, terminal_grant_challenge=NULL, terminal_grant_uid=NULL,
          terminal_grant_peer=NULL, terminal_grant_expires_at=NULL
      WHERE intent_id=$1 AND connection_method='Outbound' AND revoked_at IS NULL
        AND (cluster_uid IS NULL OR (cluster_uid=$2 AND (peer_fingerprint=$4 OR outbound_cluster_name IS NOT NULL AND peer_fingerprint IS NULL)))
        AND expires_at > clock_timestamp() AND terminal_grant_expires_at > clock_timestamp()
        AND terminal_grant_digest=$5 AND terminal_grant_challenge=$6
        AND terminal_grant_uid=$2 AND terminal_grant_peer=$4`, [intent, clusterUid, certificate, peer, digest, challenge])
      return result.rowCount === 1
    } catch (error) {
      if (error.code === '23505') return false
      throw error
    }
  },
  async revoke({ routeId, environmentId, tenantId, subjectId, intent, primaryClusterUid }, outboundOnly = false) {
    const result = await pool.query(`WITH revoked AS (
        UPDATE ok_console.cluster_enrollments
        SET revoked_at=clock_timestamp(), outbound_snapshot=NULL, inventory_retired=($6::uuid IS NOT NULL OR outbound_cluster_name IS NOT NULL),
            terminal_grant_digest=NULL, terminal_grant_challenge=NULL, terminal_grant_uid=NULL,
            terminal_grant_peer=NULL, terminal_grant_expires_at=NULL
        WHERE (CASE WHEN $4='Outbound' THEN COALESCE(outbound_cluster_name,route_id) ELSE route_id END)=$1
          AND environment_id=$2 AND tenant_id=$3 AND revoked_at IS NULL AND connection_method=$4 AND ($6::uuid IS NULL OR intent_id=$6)
          AND ($7::uuid IS NULL OR cluster_uid IS DISTINCT FROM $7)
        RETURNING intent_id, environment_id, tenant_id, route_id, connection_method, cluster_uid,
                  subject_id, created_at, activated_at, outbound_observed_at, revoked_at
      )
      INSERT INTO ok_console.cluster_deregistration_audit
        (intent_id, environment_id, tenant_id, route_id, connection_method, cluster_uid,
         registered_by, requested_at, activated_at, last_observed_at, revoked_by, revoked_at)
      SELECT intent_id, environment_id, tenant_id, route_id, connection_method, cluster_uid,
             subject_id, created_at, activated_at, outbound_observed_at, $5, revoked_at FROM revoked`,
    [routeId, environmentId, tenantId, outboundOnly ? 'Outbound' : 'Pull', subjectId, intent ?? null, primaryClusterUid ?? null])
    return result.rowCount === 1
  },
})
