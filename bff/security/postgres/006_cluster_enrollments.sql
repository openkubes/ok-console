CREATE TABLE IF NOT EXISTS ok_console.cluster_enrollments (
  route_id text NOT NULL,
  intent_id uuid NOT NULL UNIQUE,
  subject_id text NOT NULL,
  authorization_revision text NOT NULL,
  environment_id text NOT NULL,
  tenant_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  cluster_uid uuid,
  server_certificate text,
  activated_at timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (environment_id, tenant_id, route_id),
  CHECK ((cluster_uid IS NULL) = (server_certificate IS NULL)),
  CHECK (activated_at IS NULL OR cluster_uid IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS console_cluster_enrollment_live_uid
  ON ok_console.cluster_enrollments (environment_id, cluster_uid) WHERE revoked_at IS NULL AND cluster_uid IS NOT NULL;
