-- Keep the existing route key and lock the migrated enrollment to its original cluster UID.
ALTER TABLE ok_console.cluster_enrollments ADD COLUMN IF NOT EXISTS outbound_cluster_name text;

CREATE UNIQUE INDEX IF NOT EXISTS console_cluster_enrollment_outbound_name
  ON ok_console.cluster_enrollments (environment_id, tenant_id, (COALESCE(outbound_cluster_name, route_id)))
  WHERE connection_method = 'Outbound';
