ALTER TABLE ok_console.cluster_enrollments
  ADD COLUMN IF NOT EXISTS inventory_retired boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS enrollment_session_id text,
  ADD COLUMN IF NOT EXISTS terminal_grant_digest text,
  ADD COLUMN IF NOT EXISTS terminal_grant_challenge text,
  ADD COLUMN IF NOT EXISTS terminal_grant_uid uuid,
  ADD COLUMN IF NOT EXISTS terminal_grant_peer text,
  ADD COLUMN IF NOT EXISTS terminal_grant_expires_at timestamptz;

CREATE TABLE IF NOT EXISTS ok_console.cluster_deregistration_audit (
  intent_id uuid PRIMARY KEY,
  environment_id text NOT NULL,
  tenant_id text NOT NULL,
  route_id text NOT NULL,
  connection_method text NOT NULL CHECK (connection_method IN ('Pull', 'Outbound')),
  cluster_uid uuid,
  registered_by text NOT NULL,
  requested_at timestamptz NOT NULL,
  activated_at timestamptz,
  last_observed_at timestamptz,
  revoked_by text NOT NULL,
  revoked_at timestamptz NOT NULL
);
