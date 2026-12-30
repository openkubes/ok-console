-- UAM-1 M1 (ADR-Platform-052): Console resource access managed in the Console. Additive and self-contained; apply with
-- the migration identity after 032. Re-applying it is a no-op. Earlier Console images ignore these tables, so a
-- rollback keeps working on this schema and grants nothing (database grants are simply not read).
--
-- federated_users: the user directory entry of a federated (OIDC) subject, created automatically at its first verified
--   sign-in with no access, so an administrator can assign it. Entries are never deleted (founder decision 2026-12-30:
--   retired identities and historical attribution are preserved).
-- console_access_grants: one Console resource access grant: a user (Local account or federated subject, keyed by
--   provider and subject) on one cluster, all or selected namespaces, level Viewer. It decides what the Console shows;
--   it never creates Kubernetes RBAC and never issues a kubeconfig (Native Access stays separate).
--   A grant is Active or Revoked. Revoked is final: a trigger refuses any change of a revoked record, and identity and
--   scope never change. A withdrawn grant therefore cannot come back through a replay, a migration, an import or a
--   rollback and roll-forward; granting again creates a new, audited record.
-- console_access_audit: append-only, written in the same transaction as every change.
-- console_access_fence: the identity of the database the grants were recorded in (PostgreSQL system identifier, WAL
--   timeline, database OID and the grants table OID), recorded once by this migration and kept on every replay. A
--   restore from a backup, a point-in-time recovery, a failover to another timeline or a copy into another instance or
--   database no longer matches it: Console access then grants nothing until a Super Admin has reviewed the grants and
--   resumed it (audited). A grant withdrawn after the backup was taken can therefore never come back silently.
DO $migration$
BEGIN

CREATE TABLE IF NOT EXISTS ok_console.federated_users (
  id uuid PRIMARY KEY,
  environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 255),
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 255),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 255),
  email text CHECK (email IS NULL OR length(email) BETWEEN 3 AND 320),
  state text NOT NULL DEFAULT 'Active' CHECK (state IN ('Active', 'Disabled', 'Retired')),
  first_sign_in_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_sign_in_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT federated_users_subject UNIQUE (environment_id, tenant_id, provider_id, subject_id)
);

CREATE TABLE IF NOT EXISTS ok_console.console_access_grants (
  id uuid PRIMARY KEY,
  environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
  method text NOT NULL CHECK (method IN ('Local', 'OIDC')),
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 255),
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 255),
  cluster_id text NOT NULL CHECK (cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
  namespace_scope text NOT NULL CHECK (namespace_scope IN ('All', 'Selected')),
  namespaces text[] NOT NULL DEFAULT '{}',
  level text NOT NULL CHECK (level IN ('Viewer')),
  state text NOT NULL DEFAULT 'Active' CHECK (state IN ('Active', 'Revoked')),
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by text CHECK (revoked_by IS NULL OR length(revoked_by) BETWEEN 1 AND 255),
  revoked_at timestamptz,
  CONSTRAINT console_access_grants_namespaces CHECK (
    (namespace_scope = 'All' AND cardinality(namespaces) = 0)
    OR (namespace_scope = 'Selected' AND cardinality(namespaces) BETWEEN 1 AND 50)),
  CONSTRAINT console_access_grants_revoked CHECK ((state = 'Revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
-- At most one active grant per user and cluster in a scope.
CREATE UNIQUE INDEX IF NOT EXISTS console_access_grants_active_idx ON ok_console.console_access_grants
  (environment_id, tenant_id, provider_id, subject_id, cluster_id) WHERE state = 'Active';

CREATE OR REPLACE FUNCTION ok_console.console_access_grant_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'Active' THEN
      RAISE EXCEPTION 'A Console access grant starts Active' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'Revoked' THEN
    RAISE EXCEPTION 'A revoked Console access grant is final' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.environment_id, NEW.tenant_id, NEW.method, NEW.provider_id, NEW.subject_id, NEW.cluster_id,
      NEW.namespace_scope, NEW.namespaces, NEW.level, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.environment_id, OLD.tenant_id, OLD.method, OLD.provider_id, OLD.subject_id, OLD.cluster_id,
      OLD.namespace_scope, OLD.namespaces, OLD.level, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Console access grant identity and scope are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION ok_console.console_access_grant_final() FROM PUBLIC;
DROP TRIGGER IF EXISTS console_access_grant_final ON ok_console.console_access_grants;
CREATE TRIGGER console_access_grant_final BEFORE INSERT OR UPDATE ON ok_console.console_access_grants
  FOR EACH ROW EXECUTE FUNCTION ok_console.console_access_grant_final();

CREATE TABLE IF NOT EXISTS ok_console.console_access_audit (
  id bigserial PRIMARY KEY,
  grant_id uuid,
  environment_id text NOT NULL,
  tenant_id text NOT NULL,
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('Granted', 'Revoked', 'Superseded', 'Resumed')),
  method text,
  provider_id text,
  subject_id text,
  cluster_id text,
  namespace_scope text,
  namespaces text[],
  level text,
  correlation_id text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A grant change names its grant and principal; 'Resumed' (after a database recovery) names neither.
  CONSTRAINT console_access_audit_subject CHECK ((action = 'Resumed') = (grant_id IS NULL)
    AND (action = 'Resumed' OR (method IS NOT NULL AND provider_id IS NOT NULL AND subject_id IS NOT NULL AND cluster_id IS NOT NULL
      AND namespace_scope IS NOT NULL AND namespaces IS NOT NULL AND level IS NOT NULL)))
);
CREATE INDEX IF NOT EXISTS console_access_audit_grant_idx ON ok_console.console_access_audit (grant_id);

-- One row: the database identity Console access was recorded in (see the header). NULL components are unknown (a
-- managed service may restrict them) and are not compared.
CREATE TABLE IF NOT EXISTS ok_console.console_access_fence (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  system_identifier text,
  timeline text,
  database_oid oid NOT NULL,
  grants_oid oid NOT NULL,
  recorded_by text NOT NULL CHECK (length(recorded_by) BETWEEN 1 AND 255),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
BEGIN
  INSERT INTO ok_console.console_access_fence (system_identifier, timeline, database_oid, grants_oid, recorded_by)
  SELECT (SELECT system_identifier::text FROM pg_control_system()), substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8),
    (SELECT oid FROM pg_database WHERE datname = current_database()), 'ok_console.console_access_grants'::regclass::oid, 'migration'
  ON CONFLICT (singleton) DO NOTHING;
EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR object_not_in_prerequisite_state THEN
  INSERT INTO ok_console.console_access_fence (database_oid, grants_oid, recorded_by)
  SELECT (SELECT oid FROM pg_database WHERE datname = current_database()), 'ok_console.console_access_grants'::regclass::oid, 'migration'
  ON CONFLICT (singleton) DO NOTHING;
END;

END
$migration$;
-- Runtime grants (okdev: scripts/dev/okdev.sh; Helm: files/runtime-roles.sql): SELECT, INSERT, UPDATE on
-- federated_users and console_access_grants; SELECT, UPDATE on console_access_fence; INSERT on console_access_audit;
-- USAGE on its sequence. No DELETE anywhere.
