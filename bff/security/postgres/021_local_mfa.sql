-- ADR-046 amendment (standalone install): mandatory Local TOTP and the attended first administrator.
-- Additive; apply with the migration identity after 015.
-- The TOTP secret is stored only as a session-envelope ciphertext (AES-256-GCM, keyed by the session envelope keys);
-- it is bound to its account inside the envelope and never returned after enrolment. totp_last_step records the
-- newest accepted 30-second time step: a code is accepted only for a later step, so no step is accepted twice.
ALTER TABLE ok_identity.accounts
  ADD COLUMN IF NOT EXISTS totp_key_id text CHECK (length(totp_key_id) BETWEEN 1 AND 128),
  ADD COLUMN IF NOT EXISTS totp_secret text CHECK (length(totp_secret) BETWEEN 1 AND 1024),
  ADD COLUMN IF NOT EXISTS totp_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS totp_last_step bigint CHECK (totp_last_step >= 0);
ALTER TABLE ok_identity.accounts DROP CONSTRAINT IF EXISTS accounts_totp_check;
ALTER TABLE ok_identity.accounts ADD CONSTRAINT accounts_totp_check
  CHECK ((totp_key_id IS NULL) = (totp_secret IS NULL) AND (NOT totp_confirmed OR totp_secret IS NOT NULL));
-- The attended bootstrap-admin command records its operational reason and host with the Initialized event.
ALTER TABLE ok_identity.audit
  ADD COLUMN IF NOT EXISTS reason text CHECK (length(reason) BETWEEN 1 AND 256),
  ADD COLUMN IF NOT EXISTS host text CHECK (length(host) BETWEEN 1 AND 256);
ALTER TABLE ok_identity.audit DROP CONSTRAINT IF EXISTS audit_action_check;
ALTER TABLE ok_identity.audit ADD CONSTRAINT audit_action_check
  CHECK (action IN ('Initialized','Created','Disabled','Recovered','LoginGranted','LoginDenied',
                    'Enabled','RoleChanged','PasswordReset','PasswordChanged','PolicyChanged','CredentialRevoked',
                    'MfaEnrolmentSession','MfaEnrolmentStarted','MfaEnrolled','MfaReset','MfaDenied')) NOT VALID;
-- Every existing row must satisfy the complete action list.
ALTER TABLE ok_identity.audit VALIDATE CONSTRAINT audit_action_check;
-- No grant changes: the runtime already has SELECT, INSERT and UPDATE on ok_identity.accounts and INSERT on
-- ok_identity.audit; table privileges cover the new columns. The OK-258 Kubernetes runtime (row security,
-- UPDATE (revision) only) is unaffected: its client-certificate profile is the possession factor.
