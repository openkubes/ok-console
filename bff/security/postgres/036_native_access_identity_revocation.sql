-- UAM-3a (ADR-Platform-052 §16): Native Access records keyed by the identity provider's immutable subject, and an
-- explicit, durable revocation request. Additive; apply with the migration identity after 035. Re-applying it is
-- idempotent. A Console 1.3.0 ignores the new columns; it treats a Revoking record as not effective (it reads Applied
-- records only) and leaves it for the next 1.4.0 reconcile to complete.
--
-- Identity (founder requirement 2026-12-30: provider, issuer and immutable subject; never email or username):
--   provider_id, issuer and subject_id are set together, only on OIDC records created by 1.4.0 or later, and never
--   change. A record matches a session only while the installation's configured issuer equals `issuer`. Records
--   created earlier keep their identity_id binding unchanged (no re-keying, no ServiceAccount re-creation).
-- Revocation (founder requirement: requested, pending and confirmed are distinct; never report success without
-- evidence):
--   Revoking: removal was requested (revocation_requested_at/by). The record is no longer effective for the Console
--             (R1 and kubeconfig issuance), and its kubeconfigs are queued for revocation. The Kubernetes objects may
--             still exist: the reconcile deletes them when the cluster's writer is ready.
--   Revoked:  every Kubernetes object of the record was observed absent (revoked_at = confirmation time).
-- Runtime grants: as 022 (SELECT, INSERT, UPDATE on access_assignments; INSERT on the audit), plus INSERT on
-- access_assignment_revocation_audit.
DO $migration$
BEGIN
  ALTER TABLE ok_console.access_assignments
    ADD COLUMN IF NOT EXISTS provider_id text,
    ADD COLUMN IF NOT EXISTS issuer text,
    ADD COLUMN IF NOT EXISTS subject_id text,
    ADD COLUMN IF NOT EXISTS revocation_requested_at timestamptz,
    ADD COLUMN IF NOT EXISTS revocation_requested_by text;
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_subject_shape;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_subject_shape CHECK (
    (provider_id IS NULL AND issuer IS NULL AND subject_id IS NULL) OR
    -- Explicit NOT NULLs: a CHECK passes on NULL, so a partly-null subject would otherwise be accepted.
    (method = 'OIDC' AND provider_id IS NOT NULL AND issuer IS NOT NULL AND subject_id IS NOT NULL
      AND length(provider_id) BETWEEN 1 AND 255 AND issuer ~ '^https://' AND length(issuer) <= 2048
      AND length(subject_id) BETWEEN 1 AND 255));
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_state_check;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_state_check
    CHECK (state IN ('Pending', 'Applied', 'Failed', 'Revoking', 'Revoked'));
  ALTER TABLE ok_console.access_assignments DROP CONSTRAINT IF EXISTS access_assignments_revocation_request;
  ALTER TABLE ok_console.access_assignments ADD CONSTRAINT access_assignments_revocation_request CHECK (
    (state <> 'Revoking' OR (revocation_requested_at IS NOT NULL AND revocation_requested_by IS NOT NULL
      AND length(revocation_requested_by) BETWEEN 1 AND 255))
    AND ((revocation_requested_at IS NULL) = (revocation_requested_by IS NULL)));
  CREATE INDEX IF NOT EXISTS access_assignments_subject_idx ON ok_console.access_assignments (provider_id, subject_id)
    WHERE subject_id IS NOT NULL AND state <> 'Revoked';

  -- RevocationRequested is audited in its own append-only table. Every start replays 024, which re-adds its audit action
  -- list to access_assignment_audit (so does a Console 1.3.0 after a rollback): that list must keep holding for every
  -- row there (found in lab qualification: a widened list broke the next start once a removal was requested).
  CREATE TABLE IF NOT EXISTS ok_console.access_assignment_revocation_audit (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    assignment_id uuid NOT NULL,
    environment_id text NOT NULL,
    tenant_id text NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL CHECK (action = 'RevocationRequested'),
    owner text NOT NULL,
    cluster_id text NOT NULL,
    namespace text,
    scope text NOT NULL,
    method text NOT NULL,
    identity_id text NOT NULL,
    preset text NOT NULL,
    state text NOT NULL,
    correlation_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE OR REPLACE FUNCTION ok_console.access_assignment_revocation_audit_append_only() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    RAISE EXCEPTION 'The access assignment revocation audit is append-only' USING ERRCODE = '42501';
  END
  $function$;
  REVOKE ALL ON FUNCTION ok_console.access_assignment_revocation_audit_append_only() FROM PUBLIC;
  DROP TRIGGER IF EXISTS access_assignment_revocation_audit_append_only ON ok_console.access_assignment_revocation_audit;
  CREATE TRIGGER access_assignment_revocation_audit_append_only BEFORE UPDATE OR DELETE ON ok_console.access_assignment_revocation_audit
    FOR EACH ROW EXECUTE FUNCTION ok_console.access_assignment_revocation_audit_append_only();

  -- 024's rule plus the subject binding and the revocation request: once set, neither changes; a Revoking record never
  -- becomes effective again (only Revoked may follow).
  CREATE OR REPLACE FUNCTION ok_console.access_assignment_immutable() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    IF (NEW.id, NEW.environment_id, NEW.tenant_id, NEW.cluster_id, NEW.method, NEW.identity_id, NEW.namespace, NEW.preset,
        NEW.service_account, NEW.owner, NEW.created_by, NEW.created_at, NEW.scope, NEW.binding_name)
      IS DISTINCT FROM (OLD.id, OLD.environment_id, OLD.tenant_id, OLD.cluster_id, OLD.method, OLD.identity_id, OLD.namespace, OLD.preset,
        OLD.service_account, OLD.owner, OLD.created_by, OLD.created_at, OLD.scope, OLD.binding_name)
      -- The subject is set once: at creation, or when a record from before 1.4.0 is bound to its person (adoption,
      -- independent qualification B1); it never changes afterwards (access_assignments_subject_shape keeps it whole).
      OR (OLD.subject_id IS NOT NULL AND (NEW.provider_id, NEW.issuer, NEW.subject_id) IS DISTINCT FROM (OLD.provider_id, OLD.issuer, OLD.subject_id))
      OR OLD.state = 'Revoked'
      OR (OLD.state = 'Revoking' AND NEW.state NOT IN ('Revoking', 'Revoked'))
      OR (OLD.revocation_requested_at IS NOT NULL AND (NEW.revocation_requested_at, NEW.revocation_requested_by)
        IS DISTINCT FROM (OLD.revocation_requested_at, OLD.revocation_requested_by))
      OR (OLD.service_account_uid IS NOT NULL AND NEW.service_account_uid IS DISTINCT FROM OLD.service_account_uid) THEN
      RAISE EXCEPTION 'Access assignment identity, target and ownership are immutable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $function$;
  REVOKE ALL ON FUNCTION ok_console.access_assignment_immutable() FROM PUBLIC;

  -- One live ServiceAccount belongs to one person (independent qualification B1): a subject-bound record never shares
  -- a live ServiceAccount with a record of another subject. Its own trigger name, so 024 and 1.3.0 replays (which
  -- re-create access_assignment_service_account_owner) leave it in place. It stays active after a rollback: 1.3.0 writes
  -- no subject, so it refuses a 1.3.0 assignment that would join a live ServiceAccount of a subject-bound record
  -- (reported by 1.3.0 as already assigned) and never anything else.
  CREATE OR REPLACE FUNCTION ok_console.access_assignment_service_account_subject() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    IF EXISTS (SELECT 1 FROM ok_console.access_assignments a WHERE a.cluster_id = NEW.cluster_id AND a.service_account = NEW.service_account
        AND a.state <> 'Revoked' AND (a.subject_id IS NOT NULL OR NEW.subject_id IS NOT NULL)
        AND (a.provider_id, a.issuer, a.subject_id) IS DISTINCT FROM (NEW.provider_id, NEW.issuer, NEW.subject_id)) THEN
      RAISE EXCEPTION 'The Console ServiceAccount belongs to another person' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END
  $function$;
  REVOKE ALL ON FUNCTION ok_console.access_assignment_service_account_subject() FROM PUBLIC;
  DROP TRIGGER IF EXISTS access_assignment_service_account_subject ON ok_console.access_assignments;
  CREATE TRIGGER access_assignment_service_account_subject BEFORE INSERT ON ok_console.access_assignments
    FOR EACH ROW EXECUTE FUNCTION ok_console.access_assignment_service_account_subject();
END
$migration$;
