ALTER TABLE ok_console.cluster_enrollments ADD COLUMN IF NOT EXISTS authentication_method text NOT NULL DEFAULT 'OIDC'
  CHECK (authentication_method IN ('OIDC', 'Local'));
