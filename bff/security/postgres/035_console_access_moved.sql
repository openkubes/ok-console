-- UAM-1 M6 (ADR-Platform-052 §10): the audited move of a subjects.json entry to Console management.
-- Additive on 034; apply with the migration identity after 034. Re-applying it is a no-op. Earlier images ignore the
-- new audit action.
--
-- A move records that a Super Admin confirmed, at that moment, that the Console reproduces the entry's effective access
-- exactly (Console access grants, See all clusters). It changes no grant. The entry keeps applying until the operator
-- removes it from subjects.json; afterwards the user signs in as a Console-managed user with the same access.
-- console_access_options.moved_at / moved_by: the first move of that user, set only by the audited move and never
--   cleared by the Console. The audit keeps every move.
DO $migration$
BEGIN

ALTER TABLE ok_console.console_access_options ADD COLUMN IF NOT EXISTS moved_at timestamptz;
ALTER TABLE ok_console.console_access_options ADD COLUMN IF NOT EXISTS moved_by text CHECK (moved_by IS NULL OR length(moved_by) BETWEEN 1 AND 255);
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'console_access_options_moved'
    AND conrelid = 'ok_console.console_access_options'::regclass) THEN
  ALTER TABLE ok_console.console_access_options ADD CONSTRAINT console_access_options_moved
    CHECK ((moved_at IS NULL) = (moved_by IS NULL) AND (moved_at IS NULL OR method = 'OIDC'));
END IF;

ALTER TABLE ok_console.console_access_audit DROP CONSTRAINT IF EXISTS console_access_audit_record;
ALTER TABLE ok_console.console_access_audit ADD CONSTRAINT console_access_audit_record CHECK (
  (action IN ('Granted', 'Revoked', 'Superseded') AND grant_id IS NOT NULL AND method IS NOT NULL AND provider_id IS NOT NULL
    AND subject_id IS NOT NULL AND cluster_id IS NOT NULL AND namespace_scope IS NOT NULL AND namespaces IS NOT NULL AND level IS NOT NULL)
  OR (action = 'Resumed' AND grant_id IS NULL)
  OR (action IN ('SeeAllClustersOn', 'SeeAllClustersOff', 'Moved') AND grant_id IS NULL AND method IS NOT NULL AND provider_id IS NOT NULL
    AND subject_id IS NOT NULL AND cluster_id IS NULL AND namespace_scope IS NULL AND namespaces IS NULL AND level IS NULL));

END
$migration$;
