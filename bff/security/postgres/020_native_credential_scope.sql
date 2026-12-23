-- ADR-046 amendment (two-role access), RC.49. Additive; apply after 019 as the owner of local_gateway_credentials (on
-- Shared DEV: postgres). Re-applying it is idempotent.
--
-- 1. Native credentials record the environment and tenant they were issued in. The canonical login's row security
--    (deploy/kubernetes/ok258-dev-grants.sql) is keyed on these columns. Existing rows keep NULL: their scope is never
--    guessed, and the grants script refuses to install while such a row is still outstanding.
-- 2. New native rows must record that scope, and the identity and scope of every credential row are immutable for every
--    role, so no login can move a credential to another account, tenant, environment, route or cluster.
-- 3. A route's enrolled cluster UID cannot be replaced or removed while a native credential issued on it could still
--    authenticate: until the Console confirms its anchor's UID-scoped deletion (revocation_confirmed_at), or until
--    10 minutes after its expiry. Kubernetes accepted tokens up to about exp + 60 s (ADR-046 E1 evidence), and the stored
--    expiry can precede the signed one by the 300 s issuance bound. The Console revokes them through the original issuer
--    once the enrollment is revoked; until then re-enrollment fails closed (55000).
--
-- One DO statement applies all of it atomically, even outside a transaction (psql autocommit): an interrupted or failed
-- run (lock timeout, cancel, lost connection) leaves no partial change, and replaying it completes the migration.
DO $migration$
DECLARE
  writer oid := (SELECT relowner FROM pg_class WHERE oid = 'ok_console.cluster_enrollments'::regclass);
BEGIN
ALTER TABLE ok_console.local_gateway_credentials
  ADD COLUMN IF NOT EXISTS environment_id text,
  ADD COLUMN IF NOT EXISTS tenant_id text;

-- A new native credential must record its scope; an existing one (even unscoped, pre-020) stays revocable.
CREATE OR REPLACE FUNCTION ok_console.credential_identity_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'native' AND (NEW.environment_id IS NULL OR NEW.tenant_id IS NULL) THEN
      RAISE EXCEPTION 'A native credential records its environment and tenant' USING ERRCODE = '23514';
    END IF;
  ELSIF (NEW.grant_id, NEW.kind, NEW.account_id, NEW.environment_id, NEW.tenant_id, NEW.route_id, NEW.cluster_uid, NEW.enrollment_id)
    IS DISTINCT FROM (OLD.grant_id, OLD.kind, OLD.account_id, OLD.environment_id, OLD.tenant_id, OLD.route_id, OLD.cluster_uid, OLD.enrollment_id) THEN
    RAISE EXCEPTION 'Credential identity and scope are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION ok_console.credential_identity_immutable() FROM PUBLIC;
DROP TRIGGER IF EXISTS credential_identity_immutable ON ok_console.local_gateway_credentials;
CREATE TRIGGER credential_identity_immutable BEFORE INSERT OR UPDATE ON ok_console.local_gateway_credentials
  FOR EACH ROW EXECUTE FUNCTION ok_console.credential_identity_immutable();

-- Unscoped (pre-020) rows on the same route and cluster also block: their scope is unknown, so they count as outstanding.
CREATE OR REPLACE FUNCTION ok_console.enrollment_cluster_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF OLD.cluster_uid IS NOT NULL AND (TG_OP = 'DELETE' OR NEW.cluster_uid IS DISTINCT FROM OLD.cluster_uid) AND EXISTS (
    SELECT 1 FROM ok_console.local_gateway_credentials c
    WHERE c.kind = 'native' AND c.route_id = OLD.route_id AND c.cluster_uid = OLD.cluster_uid
      AND (c.environment_id IS NULL OR c.environment_id = OLD.environment_id) AND (c.tenant_id IS NULL OR c.tenant_id = OLD.tenant_id)
      AND c.revocation_confirmed_at IS NULL AND (c.expires_at IS NULL OR c.expires_at + interval '10 minutes' > clock_timestamp())) THEN
    RAISE EXCEPTION 'Native credentials on this cluster are not yet confirmed revoked' USING ERRCODE = '55000';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END
$function$;
REVOKE ALL ON FUNCTION ok_console.enrollment_cluster_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS enrollment_cluster_guard ON ok_console.cluster_enrollments;
CREATE TRIGGER enrollment_cluster_guard BEFORE UPDATE OF cluster_uid OR DELETE ON ok_console.cluster_enrollments
  FOR EACH ROW EXECUTE FUNCTION ok_console.enrollment_cluster_guard();

-- The guard runs with the enrollment writer's rights. Where that writer (the non-superuser owner of cluster_enrollments,
-- on Shared DEV ok_console) cannot read credentials, grant it exactly the columns the guard reads: no account, token,
-- anchor or state data.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE oid = writer) THEN
    EXECUTE format('GRANT SELECT (kind, route_id, cluster_uid, environment_id, tenant_id, expires_at, revocation_confirmed_at)
      ON ok_console.local_gateway_credentials TO %I', (SELECT rolname FROM pg_roles WHERE oid = writer));
  END IF;
END
$migration$;
