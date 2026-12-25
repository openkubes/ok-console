-- Mutable preferences remain constrained by the deployment Security policy.
CREATE TABLE IF NOT EXISTS ok_console.security_settings (
  installation text PRIMARY KEY,
  revision uuid NOT NULL,
  local_totp text NOT NULL CHECK (local_totp IN ('required', 'disabled')),
  idle_minutes integer NOT NULL CHECK (idle_minutes BETWEEN 1 AND 1440),
  maximum_minutes integer NOT NULL CHECK (maximum_minutes BETWEEN idle_minutes AND 1440)
);
CREATE TABLE IF NOT EXISTS ok_console.security_settings_audit (
  revision uuid PRIMARY KEY,
  installation text NOT NULL,
  actor text NOT NULL,
  method text NOT NULL CHECK (method IN ('Local', 'OIDC')),
  correlation_id text NOT NULL,
  previous jsonb NOT NULL,
  effective jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON ok_console.security_settings, ok_console.security_settings_audit FROM PUBLIC;
