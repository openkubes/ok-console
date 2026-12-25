-- OK-214 S1 credential inventory and individual revocation. Additive; apply with the migration identity after 014.
-- An Administrator may revoke another user's kubeconfig credential within the existing role hierarchy. The identity
-- audit records the actor, the target account and the revoked credential (grant ID, never the token).
ALTER TABLE ok_identity.audit ADD COLUMN IF NOT EXISTS grant_id uuid;

ALTER TABLE ok_identity.audit DROP CONSTRAINT IF EXISTS audit_action_check;
ALTER TABLE ok_identity.audit ADD CONSTRAINT audit_action_check
  CHECK (action IN ('Initialized','Created','Disabled','Recovered','LoginGranted','LoginDenied',
                    'Enabled','RoleChanged','PasswordReset','PasswordChanged','PolicyChanged','CredentialRevoked')) NOT VALID;
-- 021 extends the action list and validates every existing row. Validating here would break the replay of all
-- migrations once rows with later actions exist, for example MfaEnrolled.
-- No grant changes: the runtime already has SELECT and UPDATE on ok_console.local_gateway_credentials and
-- INSERT on ok_identity.audit.
