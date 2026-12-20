-- OK-260 Local User Management. Additive; apply with the migration identity after 005.
-- A pending reset blocks password login until the single-use code is redeemed.
-- Only a SHA-256 digest of the high-entropy code is stored; the code itself never persists.
ALTER TABLE ok_identity.accounts
  ADD COLUMN IF NOT EXISTS reset_digest text CHECK (reset_digest ~ '^[a-f0-9]{64}$'),
  ADD COLUMN IF NOT EXISTS reset_expires_at timestamptz;
ALTER TABLE ok_identity.accounts DROP CONSTRAINT IF EXISTS accounts_reset_pair_check;
ALTER TABLE ok_identity.accounts ADD CONSTRAINT accounts_reset_pair_check
  CHECK ((reset_digest IS NULL) = (reset_expires_at IS NULL));
ALTER TABLE ok_identity.audit DROP CONSTRAINT IF EXISTS audit_action_check;
ALTER TABLE ok_identity.audit ADD CONSTRAINT audit_action_check
  CHECK (action IN ('Initialized','Created','Disabled','Recovered','LoginGranted','LoginDenied',
                    'Enabled','RoleChanged','PasswordReset','PasswordChanged')) NOT VALID;
-- NOT VALID: re-applying this migration must not reject audit rows that later migrations allow (014, 015).
-- The check still applies to every new row; the latest migration validates the complete action list.
