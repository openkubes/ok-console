ALTER TABLE ok_console.cluster_enrollments
  ADD COLUMN IF NOT EXISTS connection_method text NOT NULL DEFAULT 'Pull' CHECK (connection_method IN ('Pull', 'Outbound')),
  ADD COLUMN IF NOT EXISTS peer_fingerprint text,
  ADD COLUMN IF NOT EXISTS outbound_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS outbound_observed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS console_cluster_enrollment_live_peer
  ON ok_console.cluster_enrollments (peer_fingerprint) WHERE revoked_at IS NULL AND peer_fingerprint IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS console_cluster_enrollment_outbound_uid
  ON ok_console.cluster_enrollments (environment_id, tenant_id, cluster_uid)
  WHERE connection_method = 'Outbound' AND revoked_at IS NULL AND cluster_uid IS NOT NULL;
