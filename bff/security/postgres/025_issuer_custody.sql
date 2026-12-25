-- ADR-046 amendment (final access model), OK-269 Q3: sealed custody of the native issuer's and writer's latest renewed
-- one-hour token, so a Console restart or upgrade recovers without a cluster owner's reseed. Additive and
-- self-contained; apply with the migration identity after 024. Re-applying it is idempotent.
--
-- One row per (environment, tenant, cluster, ServiceAccount UID). `sealed` is AES-256-GCM under a key derived (HKDF)
-- from the installation's envelope key `key_id`, bound by AAD to the row and the issuer identity; the database never
-- sees a usable token. Rows expire with their token (at most one hour); the Console replaces a row only with a token
-- that expires later and deletes it when the issuer is disabled or replaced.
-- Runtime grants (okdev: scripts/dev/okdev.sh): SELECT, INSERT, UPDATE, DELETE.
DO $migration$
BEGIN
CREATE TABLE IF NOT EXISTS ok_console.native_issuer_custody (
  environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
  cluster_id text NOT NULL CHECK (cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
  service_account_uid uuid NOT NULL,
  issuer_identity text NOT NULL CHECK (issuer_identity ~ '^[a-f0-9]{64}$'),
  key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 255),
  sealed text NOT NULL CHECK (sealed ~ '^c1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' AND length(sealed) <= 16384),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (environment_id, tenant_id, cluster_id, service_account_uid)
);
END
$migration$;
