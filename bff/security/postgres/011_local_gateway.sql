CREATE TABLE IF NOT EXISTS ok_console.local_gateway_tokens (
  session_digest text PRIMARY KEY REFERENCES ok_console.sessions(session_digest) ON DELETE CASCADE,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  grant_id uuid NOT NULL UNIQUE,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  gateway_generation uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS ok_console.local_gateway_audit (
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id uuid NOT NULL,
  grant_id uuid,
  installation_id text NOT NULL,
  environment_id text NOT NULL,
  tenant_id text NOT NULL,
  cluster_uid uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  profile_revision text NOT NULL,
  username text,
  operation text NOT NULL,
  outcome text NOT NULL,
  http_status integer,
  upstream_audit_id uuid,
  grant_expires_at timestamptz
);

REVOKE ALL ON ok_console.local_gateway_tokens, ok_console.local_gateway_audit FROM PUBLIC;
-- Apply as the schema owner and grant the runtime role SELECT/INSERT/UPDATE on
-- local_gateway_tokens and INSERT only on local_gateway_audit.
