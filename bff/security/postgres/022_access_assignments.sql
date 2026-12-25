-- ADR-046 amendment (GitOps optional), I2a direct write path: Console-owned access assignments. Additive and
-- self-contained; apply with the migration identity after 020. Re-applying it is idempotent.
--
-- One record per (identity, cluster) and owner `console`. File (GitOps) mappings stay in the kubeconfig profiles and win
-- every conflict; the Console refuses a direct record for an (identity, cluster) the file already maps. A record is
-- effective (R1 entry and native kubeconfig mapping) only while Applied: its ServiceAccount and RoleBinding were created
-- by the bounded per-cluster writer and observed. Revoked only once both deletions were observed.
--   Pending: journaled before any Kubernetes write.  Applied: both objects observed.
--   Failed:  a write was refused or lost; target_status records each object (no partial "effective").
--   Revoked: both objects confirmed absent.
-- Every change is audited in the same transaction in the append-only access_assignment_audit (its own table, so the
-- shared ok_identity.audit action list, which earlier migrations rewrite on every replay, stays untouched).
-- Runtime grants (okdev: scripts/dev/okdev.sh): SELECT, INSERT, UPDATE on access_assignments; INSERT on
-- access_assignment_audit; USAGE on its sequence. No DELETE: records are kept for audit.
DO $migration$
BEGIN
CREATE TABLE IF NOT EXISTS ok_console.access_assignments (
  id uuid PRIMARY KEY,
  environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
  cluster_id text NOT NULL CHECK (cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
  method text NOT NULL CHECK (method IN ('Local', 'OIDC')),
  identity_id text NOT NULL CHECK (length(identity_id) BETWEEN 1 AND 255),
  namespace text NOT NULL CHECK (namespace ~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
  preset text NOT NULL CHECK (preset IN ('Viewer')),
  service_account text NOT NULL CHECK (service_account ~ '^ok-dev-[a-f0-9]{12}$'),
  service_account_uid uuid,
  owner text NOT NULL DEFAULT 'console' CHECK (owner = 'console'),
  state text NOT NULL CHECK (state IN ('Pending', 'Applied', 'Failed', 'Revoked')),
  target_status jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  CONSTRAINT access_assignments_applied_uid CHECK (state <> 'Applied' OR service_account_uid IS NOT NULL),
  CONSTRAINT access_assignments_revoked_at CHECK ((state = 'Revoked') = (revoked_at IS NOT NULL))
);
-- At most one live record per identity and cluster in a scope.
CREATE UNIQUE INDEX IF NOT EXISTS access_assignments_live_idx ON ok_console.access_assignments
  (environment_id, tenant_id, cluster_id, method, identity_id) WHERE state <> 'Revoked';
CREATE UNIQUE INDEX IF NOT EXISTS access_assignments_service_account_idx ON ok_console.access_assignments (cluster_id, service_account);

CREATE TABLE IF NOT EXISTS ok_console.access_assignment_audit (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  assignment_id uuid NOT NULL,
  environment_id text NOT NULL,
  tenant_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('AssignmentStarted', 'AssignmentApplied', 'AssignmentFailed', 'AssignmentRevoked', 'RevocationFailed')),
  owner text NOT NULL CHECK (owner IN ('console', 'gitops')),
  cluster_id text NOT NULL,
  namespace text NOT NULL,
  method text NOT NULL,
  identity_id text NOT NULL,
  preset text NOT NULL,
  state text NOT NULL,
  target_status jsonb NOT NULL DEFAULT '{}'::jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Identity, scope, target and ownership of a record are immutable for every role; only state, the observed UID, the
-- per-target status and the timestamps move, and a Revoked record is final.
CREATE OR REPLACE FUNCTION ok_console.access_assignment_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF (NEW.id, NEW.environment_id, NEW.tenant_id, NEW.cluster_id, NEW.method, NEW.identity_id, NEW.namespace, NEW.preset,
      NEW.service_account, NEW.owner, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.environment_id, OLD.tenant_id, OLD.cluster_id, OLD.method, OLD.identity_id, OLD.namespace, OLD.preset,
      OLD.service_account, OLD.owner, OLD.created_by, OLD.created_at)
    OR OLD.state = 'Revoked'
    OR (OLD.service_account_uid IS NOT NULL AND NEW.service_account_uid IS DISTINCT FROM OLD.service_account_uid) THEN
    RAISE EXCEPTION 'Access assignment identity, target and ownership are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION ok_console.access_assignment_immutable() FROM PUBLIC;
DROP TRIGGER IF EXISTS access_assignment_immutable ON ok_console.access_assignments;
CREATE TRIGGER access_assignment_immutable BEFORE UPDATE ON ok_console.access_assignments
  FOR EACH ROW EXECUTE FUNCTION ok_console.access_assignment_immutable();

REVOKE ALL ON ok_console.access_assignments, ok_console.access_assignment_audit FROM PUBLIC;
END
$migration$;
