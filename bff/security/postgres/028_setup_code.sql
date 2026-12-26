-- Founder D3: browser first-time setup. One pending single-use code per installation, stored only as a SHA-256 digest
-- with its expiry on the singleton that already serializes the one-time initialize. Initialize clears it.
ALTER TABLE ok_identity.state ADD COLUMN IF NOT EXISTS setup_digest text CHECK (setup_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE ok_identity.state ADD COLUMN IF NOT EXISTS setup_expires_at timestamptz;
