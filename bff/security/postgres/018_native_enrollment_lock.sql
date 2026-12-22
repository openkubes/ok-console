-- ADR-046 amendment (two-role access) on the canonical split role model. Additive; apply with the migration identity
-- after 017. Native issuance must hold the exact active Pull enrollment row FOR SHARE while it commits Issued, so that
-- a concurrent revocation, replacement or certificate change serializes with delivery. PostgreSQL requires UPDATE
-- privilege for a row lock, and the canonical Local login must never hold UPDATE on enrollments. This function takes
-- exactly that one shared row lock with its owner's privileges and returns only whether the row matched: no row data,
-- no writes. The lock lasts until the caller's transaction ends. Its owner is the role that applies this migration:
-- on Shared DEV the non-superuser owner of ok_console.cluster_enrollments, never a superuser. EXECUTE is granted per
-- deployment to the one login that issues native credentials, never to PUBLIC.
--
-- One DO statement creates the function and revokes PUBLIC's default EXECUTE atomically, even outside a transaction.
-- Re-applying it replaces only the body and keeps the owner and grants.
DO $migration$
BEGIN
  CREATE OR REPLACE FUNCTION ok_console.native_lock_enrollment(route text, intent uuid, cluster uuid, environment text,
      tenant text, certificate text)
    RETURNS boolean
    LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
  AS $function$
    SELECT count(*) = 1 FROM (
      SELECT 1 FROM ok_console.cluster_enrollments
      WHERE route_id = route AND intent_id = intent AND cluster_uid = cluster AND environment_id = environment
        AND tenant_id = tenant AND connection_method = 'Pull' AND activated_at IS NOT NULL AND revoked_at IS NULL
        AND server_certificate = certificate
      FOR SHARE
    ) AS locked
  $function$;
  REVOKE ALL ON FUNCTION ok_console.native_lock_enrollment(text, uuid, uuid, text, text, text) FROM PUBLIC;
END
$migration$;
