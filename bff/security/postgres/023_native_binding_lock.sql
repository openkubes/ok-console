-- ADR-046 amendment (two-role access): native access for a cluster registered either way, Pull or Outbound, with one
-- security model. Additive; apply with the migration identity after 022, like 018: on Shared DEV as the non-superuser
-- owner of ok_console.cluster_enrollments, never a superuser. 018 stays as it is and stays replayable.
--
-- Native issuance holds the exact active enrollment row of its cluster FOR SHARE while it commits Issued, so that a
-- concurrent revocation, replacement or re-pin serializes with delivery. The issuing login must never hold UPDATE on
-- enrollments, so this function takes exactly that one shared row lock with its owner's privileges and returns only
-- whether the row matched: no row data, no writes. The lock lasts until the caller's transaction ends.
--
-- The row must be the only live enrollment of this cluster UID in the environment and tenant (006 already keeps one per
-- environment; the function checks it again rather than rely on an index elsewhere), and its pin must be
-- unchanged: for Pull the enrolled server certificate (as 018), for Outbound the connector's peer certificate
-- fingerprint, which the Outbound receiver authenticates every observation against. The connection method is an
-- explicit argument, so a pin of one kind is never compared with the other.
--
-- EXECUTE is granted per deployment to the one login that issues native credentials, never to PUBLIC. One DO statement
-- creates the function and revokes PUBLIC's default EXECUTE atomically, even outside a transaction. Re-applying it
-- replaces only the body and keeps the owner and grants.
DO $migration$
BEGIN
  CREATE OR REPLACE FUNCTION ok_console.native_lock_binding(route text, intent uuid, cluster uuid, environment text,
      tenant text, method text, pin text)
    RETURNS boolean
    LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
  AS $function$
    SELECT count(*) = 1 FROM (
      SELECT 1 FROM ok_console.cluster_enrollments e
      WHERE e.route_id = route AND e.intent_id = intent AND e.cluster_uid = cluster AND e.environment_id = environment
        AND e.tenant_id = tenant AND e.connection_method = method AND e.activated_at IS NOT NULL AND e.revoked_at IS NULL
        AND CASE method WHEN 'Pull' THEN e.server_certificate = pin
                        WHEN 'Outbound' THEN e.peer_fingerprint = pin END
        AND NOT EXISTS (SELECT 1 FROM ok_console.cluster_enrollments other
          WHERE other.cluster_uid = cluster AND other.environment_id = environment AND other.tenant_id = tenant
            AND other.intent_id <> intent AND other.revoked_at IS NULL
            AND (other.activated_at IS NOT NULL OR other.expires_at > clock_timestamp()))
      FOR SHARE OF e
    ) AS locked
  $function$;
  REVOKE ALL ON FUNCTION ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text) FROM PUBLIC;
END
$migration$;
