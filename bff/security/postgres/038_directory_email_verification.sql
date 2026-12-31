-- Display provenance only. Existing addresses have unknown verification status.
-- Matching the sign-in timestamp also invalidates the marker after an older writer signs the user in.
ALTER TABLE ok_console.federated_users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
