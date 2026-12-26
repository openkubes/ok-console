-- No plaintext settings, API keys, prompts, provider responses or session tokens.
CREATE TABLE IF NOT EXISTS ok_console.okai_provider (
  installation text PRIMARY KEY, revision uuid NOT NULL, key_id text NOT NULL,
  ciphertext text NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS ok_console.okai_provider_audit (
  revision uuid PRIMARY KEY, installation text NOT NULL, actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('save','remove')),
  provider text NOT NULL, model text NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON ok_console.okai_provider, ok_console.okai_provider_audit FROM PUBLIC;
