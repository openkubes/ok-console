-- ADR-046 amendment (final access model), decisions 3–5: Developer assignments carry one namespace OR the
-- all-namespaces scope, and the Viewer or Editor level. Additive; apply with the migration identity after 023.
-- Re-applying it (after 022 and 023 replay) is idempotent: 022's CREATE ... IF NOT EXISTS statements skip the objects
-- this migration replaced under the same names.
--
--   scope 'Namespace': `namespace` names the one target namespace.  scope 'All': `namespace` is NULL; the reconcile
--   binds every eligible namespace (never a protected one) and records each namespace's status in target_status.
--   Uniqueness: one live record per (identity, cluster, scope), where the scope is the namespace or "all".
--   One Console ServiceAccount per (identity, cluster), shared by that identity's live records on the cluster (one
--   kubeconfig); a live ServiceAccount name never belongs to two identities. `binding_name` is the RoleBinding name the
--   record uses in each namespace (NULL for 022 records, whose RoleBinding is named like the ServiceAccount).
-- Records stay immutable (identity, cluster, scope, level, ServiceAccount, binding) and append-only audited.
-- Runtime grants are unchanged (022: SELECT, INSERT, UPDATE on access_assignments; INSERT on the audit).
DO $migration$
BEGIN
  ALTER TABLE ok_console.access_assignments
    ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'Namespace',
    ADD COLUMN IF NOT EXISTS binding_name text;
  ALTER TABLE ok_console.access_assignments ALTER COLUMN namespace DROP NOT NULL;
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_preset_check;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_preset_check CHECK (preset IN ('Viewer', 'Editor'));
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_scope_shape;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_scope_shape CHECK (
    (scope = 'Namespace' AND namespace IS NOT NULL) OR (scope = 'All' AND namespace IS NULL));
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_binding_name;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_binding_name CHECK (
    binding_name IS NULL OR binding_name ~ '^ok-dev-[a-f0-9]{12}-[a-f0-9]{8}$');

  -- 022 kept one live record per identity and cluster and a unique ServiceAccount per record. Replace both under their
  -- own names (so a 022 replay leaves them alone), only while they still have the 022 shape.
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'ok_console' AND indexname = 'access_assignments_live_idx'
      AND indexdef NOT LIKE '%COALESCE%') THEN
    DROP INDEX ok_console.access_assignments_live_idx;
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS access_assignments_live_idx ON ok_console.access_assignments
    (environment_id, tenant_id, cluster_id, method, identity_id, (COALESCE(namespace, '*'))) WHERE state <> 'Revoked';
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'ok_console' AND c.relname = 'access_assignments_service_account_idx' AND i.indisunique) THEN
    DROP INDEX ok_console.access_assignments_service_account_idx;
  END IF;
  CREATE INDEX IF NOT EXISTS access_assignments_service_account_idx ON ok_console.access_assignments (cluster_id, service_account);

  ALTER TABLE ok_console.access_assignment_audit ALTER COLUMN namespace DROP NOT NULL;
  ALTER TABLE ok_console.access_assignment_audit ADD COLUMN IF NOT EXISTS scope text;
  ALTER TABLE ok_console.access_assignment_audit DROP CONSTRAINT IF EXISTS access_assignment_audit_action_check;
  ALTER TABLE ok_console.access_assignment_audit ADD CONSTRAINT access_assignment_audit_action_check CHECK (action IN ('AssignmentStarted',
    'AssignmentApplied', 'AssignmentFailed', 'AssignmentRevoked', 'RevocationFailed', 'AssignmentReconciled'));

  CREATE OR REPLACE FUNCTION ok_console.access_assignment_immutable() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    IF (NEW.id, NEW.environment_id, NEW.tenant_id, NEW.cluster_id, NEW.method, NEW.identity_id, NEW.namespace, NEW.preset,
        NEW.service_account, NEW.owner, NEW.created_by, NEW.created_at, NEW.scope, NEW.binding_name)
      IS DISTINCT FROM (OLD.id, OLD.environment_id, OLD.tenant_id, OLD.cluster_id, OLD.method, OLD.identity_id, OLD.namespace, OLD.preset,
        OLD.service_account, OLD.owner, OLD.created_by, OLD.created_at, OLD.scope, OLD.binding_name)
      OR OLD.state = 'Revoked'
      OR (OLD.service_account_uid IS NOT NULL AND NEW.service_account_uid IS DISTINCT FROM OLD.service_account_uid) THEN
      RAISE EXCEPTION 'Access assignment identity, target and ownership are immutable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $function$;
  REVOKE ALL ON FUNCTION ok_console.access_assignment_immutable() FROM PUBLIC;

  -- A live ServiceAccount belongs to exactly one identity on its cluster.
  CREATE OR REPLACE FUNCTION ok_console.access_assignment_service_account_owner() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    IF EXISTS (SELECT 1 FROM ok_console.access_assignments a WHERE a.cluster_id = NEW.cluster_id AND a.service_account = NEW.service_account
        AND a.state <> 'Revoked' AND (a.environment_id, a.tenant_id, a.method, a.identity_id)
          IS DISTINCT FROM (NEW.environment_id, NEW.tenant_id, NEW.method, NEW.identity_id)) THEN
      RAISE EXCEPTION 'The Console ServiceAccount belongs to another identity' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END
  $function$;
  REVOKE ALL ON FUNCTION ok_console.access_assignment_service_account_owner() FROM PUBLIC;
  DROP TRIGGER IF EXISTS access_assignment_service_account_owner ON ok_console.access_assignments;
  CREATE TRIGGER access_assignment_service_account_owner BEFORE INSERT ON ok_console.access_assignments
    FOR EACH ROW EXECUTE FUNCTION ok_console.access_assignment_service_account_owner();
END
$migration$;
