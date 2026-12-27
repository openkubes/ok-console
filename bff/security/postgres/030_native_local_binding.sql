-- Native access for the automatically discovered Local Cluster (Console 0.1.4). Additive; apply with the migration
-- identity after 029, like 017 and 020.
--
-- A native credential is bound either to a cluster registration (Pull or Outbound: route_id and enrollment_id name
-- the enrollment it was issued on, as before) or to the Local Cluster: the cluster the Console runs on, observed by
-- the bundled observer and pinned by its kube-system UID (producer.clusterUid). A Local credential has no
-- enrollment, so route_id and enrollment_id stay NULL. There is no invented identifier. `binding` says which, never
-- changes, and decides which lifecycle rule withdraws the credential:
-- - Enrollment: the enrollment is revoked, replaced or re-pinned;
-- - Local: the Local Cluster UID pin changes, or no enabled Local profile exists.
-- Expiry, revocation, anchor reconciliation and audit are the same for both.
--
-- One DO statement applies all of it atomically, even outside a transaction (psql autocommit), like 020: a failed run
-- leaves no partial change, and replaying it completes the migration. Re-applying it is a no-op.
DO $migration$
BEGIN

-- Existing rows (native and gateway alike, both issued on an enrollment) take the default without an UPDATE.
ALTER TABLE ok_console.local_gateway_credentials
  ADD COLUMN IF NOT EXISTS binding text NOT NULL DEFAULT 'Enrollment' CHECK (binding IN ('Enrollment', 'Local'));

ALTER TABLE ok_console.local_gateway_credentials DROP CONSTRAINT IF EXISTS local_gateway_credentials_kind_shape;
ALTER TABLE ok_console.local_gateway_credentials ADD CONSTRAINT local_gateway_credentials_kind_shape CHECK (
  (kind = 'gateway' AND token_digest IS NOT NULL AND native_state IS NULL AND binding = 'Enrollment')
  OR (kind = 'native' AND token_digest IS NULL AND native_state IS NOT NULL
      AND cluster_uid IS NOT NULL AND service_account IS NOT NULL
      AND service_account_uid IS NOT NULL AND anchor_name IS NOT NULL
      AND (native_state <> 'Issued' OR anchor_uid IS NOT NULL)
      AND ((binding = 'Enrollment' AND route_id IS NOT NULL AND enrollment_id IS NOT NULL)
        OR (binding = 'Local' AND route_id IS NULL AND enrollment_id IS NULL)))) NOT VALID;
ALTER TABLE ok_console.local_gateway_credentials VALIDATE CONSTRAINT local_gateway_credentials_kind_shape;

-- 020's identity fence, extended by `binding`: a credential never moves between the two lifecycles.
CREATE OR REPLACE FUNCTION ok_console.credential_identity_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'native' AND (NEW.environment_id IS NULL OR NEW.tenant_id IS NULL) THEN
      RAISE EXCEPTION 'A native credential records its environment and tenant' USING ERRCODE = '23514';
    END IF;
  ELSIF (NEW.grant_id, NEW.kind, NEW.account_id, NEW.environment_id, NEW.tenant_id, NEW.route_id, NEW.cluster_uid, NEW.enrollment_id, NEW.binding)
    IS DISTINCT FROM (OLD.grant_id, OLD.kind, OLD.account_id, OLD.environment_id, OLD.tenant_id, OLD.route_id, OLD.cluster_uid, OLD.enrollment_id, OLD.binding) THEN
    RAISE EXCEPTION 'Credential identity and scope are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION ok_console.credential_identity_immutable() FROM PUBLIC;

-- The audit of a Local credential has no enrollment either. Only native records may omit it; gateway records keep it.
ALTER TABLE ok_console.local_gateway_audit ALTER COLUMN enrollment_id DROP NOT NULL;
ALTER TABLE ok_console.local_gateway_audit DROP CONSTRAINT IF EXISTS local_gateway_audit_enrollment_shape;
ALTER TABLE ok_console.local_gateway_audit ADD CONSTRAINT local_gateway_audit_enrollment_shape
  CHECK (enrollment_id IS NOT NULL OR username LIKE 'native:%') NOT VALID;
ALTER TABLE ok_console.local_gateway_audit VALIDATE CONSTRAINT local_gateway_audit_enrollment_shape;

END
$migration$;
-- No grant changes: the runtime already has SELECT, INSERT and UPDATE on local_gateway_credentials (a new column of a
-- table is covered by table-level privileges) and INSERT on local_gateway_audit.
