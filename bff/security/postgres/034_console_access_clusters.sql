-- UAM-1 M2 (ADR-Platform-052 D3, D7): Console access on all clusters and the per-user "See all clusters" option.
-- Additive on 033; apply with the migration identity after 033. Re-applying it is a no-op. Earlier images keep working:
-- an M1 image reads an all-clusters grant as a cluster that does not exist (it grants nothing), and v1.2.7 ignores the
-- tables altogether.
--
-- console_access_grants.cluster_id '*': All clusters, including clusters activated later. At most one active
--   all-clusters grant per user (the active index of 033). Revoked stays final (033 trigger).
-- console_access_options: per-user options. see_all_clusters shows display-only status rows for the installation's
--   activated clusters the user has no access to (the v1.2.7 visibility.all rows). It never grants resource access.
--   An option is changed in place, and each change is audited. Like grants, options give nothing while Console access
--   is paused after a database recovery (033 fence).
DO $migration$
BEGIN

ALTER TABLE ok_console.console_access_grants DROP CONSTRAINT IF EXISTS console_access_grants_cluster_id_check;
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'console_access_grants_cluster'
    AND conrelid = 'ok_console.console_access_grants'::regclass) THEN
  ALTER TABLE ok_console.console_access_grants ADD CONSTRAINT console_access_grants_cluster
    CHECK (cluster_id = '*' OR cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$');
END IF;

CREATE TABLE IF NOT EXISTS ok_console.console_access_options (
  environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
  tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
  method text NOT NULL CHECK (method IN ('Local', 'OIDC')),
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 255),
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 255),
  see_all_clusters boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (environment_id, tenant_id, provider_id, subject_id)
);

-- The audit names an option change with its principal and no grant or scope.
ALTER TABLE ok_console.console_access_audit DROP CONSTRAINT IF EXISTS console_access_audit_action_check;
ALTER TABLE ok_console.console_access_audit DROP CONSTRAINT IF EXISTS console_access_audit_subject;
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'console_access_audit_record'
    AND conrelid = 'ok_console.console_access_audit'::regclass) THEN
  ALTER TABLE ok_console.console_access_audit ADD CONSTRAINT console_access_audit_record CHECK (
    (action IN ('Granted', 'Revoked', 'Superseded') AND grant_id IS NOT NULL AND method IS NOT NULL AND provider_id IS NOT NULL
      AND subject_id IS NOT NULL AND cluster_id IS NOT NULL AND namespace_scope IS NOT NULL AND namespaces IS NOT NULL AND level IS NOT NULL)
    OR (action = 'Resumed' AND grant_id IS NULL)
    OR (action IN ('SeeAllClustersOn', 'SeeAllClustersOff') AND grant_id IS NULL AND method IS NOT NULL AND provider_id IS NOT NULL
      AND subject_id IS NOT NULL AND cluster_id IS NULL AND namespace_scope IS NULL AND namespaces IS NULL AND level IS NULL));
END IF;

END
$migration$;
-- Runtime grants (okdev: scripts/dev/okdev.sh; Helm: files/runtime-roles.sql): SELECT, INSERT, UPDATE on
-- console_access_options. No DELETE.
