-- OK-262 multiple independently revocable Local kubeconfig credentials. Additive; apply with the migration identity
-- after 015. A new download no longer replaces earlier credentials; each one carries an optional label and the time
-- of its last use, and the installation caps the active credentials per account and access profile.
ALTER TABLE ok_console.local_gateway_credentials ADD COLUMN IF NOT EXISTS label text
  CHECK (label IS NULL OR label ~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$');
-- Updated at most once a minute by the gateway; never extends or changes authorization.
ALTER TABLE ok_console.local_gateway_credentials ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
-- Set by a Super Admin (audited PolicyChanged). Applies at issuance; existing credentials stay valid above a lowered cap.
ALTER TABLE ok_console.local_credential_policy ADD COLUMN IF NOT EXISTS max_active_credentials integer NOT NULL DEFAULT 5
  CHECK (max_active_credentials BETWEEN 1 AND 20);
-- No grant changes: the runtime already has SELECT and UPDATE on both tables.
