-- OK-261 Local Get Kubeconfig credentials, independent of browser sessions. Additive; apply after 011.
-- A credential stays valid across logout and Console restarts until it expires or is revoked. Every use
-- still requires the enabled account, the pinned access profile revision, an active enrollment and native
-- target RBAC. Only the SHA-256 digest of the bearer token is stored.
-- expires_at NULL is reserved for a future installation policy ("Never expires"); such credentials remain revocable.
CREATE TABLE IF NOT EXISTS ok_console.local_gateway_credentials (
  grant_id uuid PRIMARY KEY,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  account_id uuid NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz CHECK (expires_at IS NULL OR expires_at > issued_at),
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IN ('Replaced', 'Revoked')),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS local_gateway_credentials_active_idx
  ON ok_console.local_gateway_credentials (account_id, revision) WHERE revoked_at IS NULL;

REVOKE ALL ON ok_console.local_gateway_credentials FROM PUBLIC;
-- Apply as the schema owner and grant the runtime role SELECT, INSERT and UPDATE on
-- local_gateway_credentials. Session-bound local_gateway_tokens rows from 011 are no longer issued or accepted.
