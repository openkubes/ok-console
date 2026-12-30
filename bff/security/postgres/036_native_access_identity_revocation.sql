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
-- Runtime grants are unchanged (022: SELECT, INSERT, UPDATE on access_assignments; INSERT on the audit).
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

  ALTER TABLE ok_console.access_assignment_audit DROP CONSTRAINT IF EXISTS access_assignment_audit_action_check;
  ALTER TABLE ok_console.access_assignment_audit ADD CONSTRAINT access_assignment_audit_action_check CHECK (action IN ('AssignmentStarted',
    'AssignmentApplied', 'AssignmentFailed', 'AssignmentRevoked', 'RevocationFailed', 'AssignmentReconciled', 'RevocationRequested'));

  -- 024's rule plus the subject binding and the revocation request: once set, neither changes; a Revoking record never
  -- becomes effective again (only Revoked may follow).
  CREATE OR REPLACE FUNCTION ok_console.access_assignment_immutable() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $function$
  BEGIN
    IF (NEW.id, NEW.environment_id, NEW.tenant_id, NEW.cluster_id, NEW.method, NEW.identity_id, NEW.namespace, NEW.preset,
        NEW.service_account, NEW.owner, NEW.created_by, NEW.created_at, NEW.scope, NEW.binding_name,
        NEW.provider_id, NEW.issuer, NEW.subject_id)
      IS DISTINCT FROM (OLD.id, OLD.environment_id, OLD.tenant_id, OLD.cluster_id, OLD.method, OLD.identity_id, OLD.namespace, OLD.preset,
        OLD.service_account, OLD.owner, OLD.created_by, OLD.created_at, OLD.scope, OLD.binding_name,
        OLD.provider_id, OLD.issuer, OLD.subject_id)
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
END
$migration$;
