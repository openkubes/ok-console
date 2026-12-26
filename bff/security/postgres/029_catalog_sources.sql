-- App Catalog M1: Git sources registered by a Super Admin (docs/architecture/app-catalog-git-connector.md §1, §7).
-- The read credential is sealed with the session envelope keys (key_id, ciphertext); it is never stored in plaintext,
-- returned or logged. The CA bundle is public and stays in plaintext. No repository content is stored.
CREATE TABLE IF NOT EXISTS ok_console.catalog_sources (
  id uuid PRIMARY KEY,
  installation text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$'),
  url text NOT NULL CHECK (url ~ '^https://' AND length(url) <= 500),
  default_ref text NOT NULL CHECK (length(default_ref) BETWEEN 1 AND 200),
  username text NOT NULL CHECK (length(username) BETWEEN 1 AND 100),
  ca_pem text CHECK (ca_pem IS NULL OR length(ca_pem) <= 65536),
  key_id text,
  ciphertext text,
  revision uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (installation, name),
  CHECK ((key_id IS NULL) = (ciphertext IS NULL))
);
CREATE TABLE IF NOT EXISTS ok_console.catalog_sources_audit (
  revision uuid PRIMARY KEY,
  installation text NOT NULL,
  source_id uuid NOT NULL,
  actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('add', 'change', 'remove')),
  name text NOT NULL,
  url text NOT NULL,
  credential_changed boolean NOT NULL,
  correlation_id text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON ok_console.catalog_sources, ok_console.catalog_sources_audit FROM PUBLIC;
