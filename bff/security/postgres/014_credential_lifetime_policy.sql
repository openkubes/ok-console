-- OK-261 installation-wide Local kubeconfig credential lifetime policy and the Super Admin role.
-- Additive; apply with the migration identity after 012 and 013.
-- Super Admin is an Administrator who may also change installation policy and grant or remove Super Admin.
ALTER TABLE ok_identity.accounts ADD COLUMN IF NOT EXISTS super_admin boolean NOT NULL DEFAULT false;
ALTER TABLE ok_identity.accounts DROP CONSTRAINT IF EXISTS accounts_super_admin_check;
ALTER TABLE ok_identity.accounts ADD CONSTRAINT accounts_super_admin_check CHECK (NOT super_admin OR administrator);
-- Existing installations: every currently enabled Administrator keeps full control as Super Admin.
-- Runs only while no Super Admin exists, so re-applying the migration never grants more.
UPDATE ok_identity.accounts SET super_admin = true, revision = revision + 1
  WHERE administrator AND enabled AND NOT EXISTS (SELECT 1 FROM ok_identity.accounts WHERE super_admin);

ALTER TABLE ok_identity.audit DROP CONSTRAINT IF EXISTS audit_action_check;
ALTER TABLE ok_identity.audit ADD CONSTRAINT audit_action_check
  CHECK (action IN ('Initialized','Created','Disabled','Recovered','LoginGranted','LoginDenied',
                    'Enabled','RoleChanged','PasswordReset','PasswordChanged','PolicyChanged')) NOT VALID;
-- 015 extends the action list and validates every existing row. Validating here would break the replay of all
-- migrations (okdev and any re-apply) once rows with later actions exist, for example CredentialRevoked.

-- lifetime_days NULL means "Never expires". The policy applies when a credential is issued; it never
-- changes credentials that already exist, which remain individually revocable.
CREATE TABLE IF NOT EXISTS ok_console.local_credential_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  lifetime_days integer CHECK (lifetime_days IS NULL OR lifetime_days BETWEEN 1 AND 3650),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid
);
INSERT INTO ok_console.local_credential_policy (singleton, lifetime_days) VALUES (true, 30) ON CONFLICT DO NOTHING;
REVOKE ALL ON ok_console.local_credential_policy FROM PUBLIC;
-- Grant the ok-local runtime role SELECT, UPDATE; a gateway-only runtime role needs SELECT.
