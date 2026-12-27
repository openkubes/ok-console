-- ADR-046 amendment (two-role access): native Secret-bound Developer credentials. Additive; apply with the migration
-- identity after 016. Native rows share the credential inventory, cap, revoke surfaces and audit table with the Local
-- gateway. They never store a token or its digest: the bearer is minted by the target Kubernetes API, bound to an
-- anchor Secret, and revoked by deleting that anchor by UID. `revision` holds the native profile generation.
ALTER TABLE ok_console.local_gateway_credentials
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'gateway' CHECK (kind IN ('gateway', 'native')),
  ADD COLUMN IF NOT EXISTS route_id text,
  ADD COLUMN IF NOT EXISTS cluster_uid uuid,
  ADD COLUMN IF NOT EXISTS enrollment_id uuid,
  ADD COLUMN IF NOT EXISTS service_account text,
  ADD COLUMN IF NOT EXISTS service_account_uid uuid,
  ADD COLUMN IF NOT EXISTS anchor_name text,
  ADD COLUMN IF NOT EXISTS anchor_uid uuid,
  -- Starting: journaled before any Kubernetes write. Issued: bearer delivered after audit. RevokePending: durable
  -- revocation intent. Revoked: anchor deletion confirmed. CleanupRequired: an administrator must verify and delete
  -- the anchor by UID (lost create result or UID mismatch); no token was or will be minted for it by Console.
  ADD COLUMN IF NOT EXISTS native_state text CHECK (native_state IN ('Starting', 'Issued', 'RevokePending', 'Revoked', 'CleanupRequired')),
  ADD COLUMN IF NOT EXISTS revocation_confirmed_at timestamptz;

ALTER TABLE ok_console.local_gateway_credentials ALTER COLUMN token_digest DROP NOT NULL;

ALTER TABLE ok_console.local_gateway_credentials DROP CONSTRAINT IF EXISTS local_gateway_credentials_kind_shape;
ALTER TABLE ok_console.local_gateway_credentials ADD CONSTRAINT local_gateway_credentials_kind_shape CHECK (
  (kind = 'gateway' AND token_digest IS NOT NULL AND native_state IS NULL)
  OR (kind = 'native' AND token_digest IS NULL AND native_state IS NOT NULL AND route_id IS NOT NULL
      AND cluster_uid IS NOT NULL AND enrollment_id IS NOT NULL AND service_account IS NOT NULL
      AND service_account_uid IS NOT NULL AND anchor_name IS NOT NULL
      AND (native_state <> 'Issued' OR anchor_uid IS NOT NULL))) NOT VALID;
-- 030 redefines this constraint (Local Cluster credentials have no route or enrollment) and validates every existing
-- row. Validating here would break the replay of all migrations on every start once such rows exist.

-- The reconciler reads pending revocations per cluster.
CREATE INDEX IF NOT EXISTS local_gateway_credentials_native_pending_idx
  ON ok_console.local_gateway_credentials (cluster_uid) WHERE kind = 'native' AND native_state IN ('RevokePending', 'CleanupRequired');
-- No grant changes: the runtime already has SELECT, INSERT and UPDATE on local_gateway_credentials and INSERT on
-- local_gateway_audit.
