-- UAM-3a (ADR-Platform-052 §16.3, §16.5): Console-managed Native Access profiles from attended, owner-authorized
-- onboarding. Additive; apply with the migration identity after 036. Re-applying it is idempotent. A Console 1.3.0
-- ignores these tables (it serves profile files only).
--
-- native_cluster_profiles: one row per approved profile generation. At most one Active or DisablePending row per
--   cluster; a renewal or rotation inserts the next generation and marks the previous one Replaced. Only non-secret
--   values are stored (API server, CA, audience, ServiceAccount names and UIDs). Tokens are never stored here: the
--   issuer's and writer's renewed tokens live in the sealed issuer custody (025), the owner's bootstrap tokens only in
--   the Console's memory until approval.
-- native_onboarding_requests: a single-use code (stored as a SHA-256 hash only) bound to one cluster, its pinned UID
--   and its enrollment or the Local pin, valid 30 minutes; a verified submission waits at most 30 more minutes. States: Open → Submitted (verified, waiting for approval) →
--   Approved | Rejected | Expired | Refused (a submission that failed verification; the code is consumed).
-- native_onboarding_audit: append-only.
-- Runtime grants (runtime-roles.sql, okdev.sh): SELECT, INSERT, UPDATE on the two tables; INSERT on the audit. No
-- DELETE.
DO $migration$
BEGIN
  CREATE TABLE IF NOT EXISTS ok_console.native_cluster_profiles (
    id uuid PRIMARY KEY,
    environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
    tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
    cluster_id text NOT NULL CHECK (cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
    cluster_name text NOT NULL CHECK (cluster_name ~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
    binding text NOT NULL CHECK (binding IN ('Local', 'Pull', 'Outbound')),
    route_id text CHECK (route_id IS NULL OR length(route_id) BETWEEN 1 AND 255),
    cluster_uid uuid NOT NULL,
    enrollment_id uuid,
    api_server text NOT NULL CHECK (api_server ~ '^https://' AND length(api_server) <= 2048),
    api_ca text NOT NULL CHECK (length(api_ca) BETWEEN 1 AND 65536),
    audience text NOT NULL CHECK (length(audience) BETWEEN 1 AND 255),
    issuer_sa_uid uuid NOT NULL,
    writer_sa_uid uuid NOT NULL,
    super_admin_sa_uid uuid,
    generation integer NOT NULL CHECK (generation >= 1),
    state text NOT NULL CHECK (state IN ('Active', 'DisablePending', 'Disabled', 'Replaced')),
    request_id uuid NOT NULL,
    approved_by text NOT NULL CHECK (length(approved_by) BETWEEN 1 AND 255),
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    disable_requested_by text,
    disable_requested_at timestamptz,
    ended_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((binding = 'Local') = (enrollment_id IS NULL)),
    CHECK ((binding = 'Local') = (route_id IS NULL)),
    CHECK (issuer_sa_uid <> writer_sa_uid),
    CHECK (state NOT IN ('DisablePending', 'Disabled') OR (disable_requested_by IS NOT NULL AND disable_requested_at IS NOT NULL)),
    CHECK ((state IN ('Disabled', 'Replaced')) = (ended_at IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS native_cluster_profiles_live ON ok_console.native_cluster_profiles
    (environment_id, tenant_id, cluster_id) WHERE state IN ('Active', 'DisablePending');
  CREATE UNIQUE INDEX IF NOT EXISTS native_cluster_profiles_live_uid ON ok_console.native_cluster_profiles
    (environment_id, tenant_id, cluster_uid) WHERE state IN ('Active', 'DisablePending');
  CREATE UNIQUE INDEX IF NOT EXISTS native_cluster_profiles_generation ON ok_console.native_cluster_profiles
    (environment_id, tenant_id, cluster_id, generation);

  CREATE TABLE IF NOT EXISTS ok_console.native_onboarding_requests (
    id uuid PRIMARY KEY,
    environment_id text NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 255),
    tenant_id text NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 255),
    cluster_id text NOT NULL CHECK (cluster_id ~ '^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
    kind text NOT NULL CHECK (kind IN ('Setup', 'Renew')),
    binding text NOT NULL CHECK (binding IN ('Local', 'Pull', 'Outbound')),
    cluster_uid uuid NOT NULL,
    enrollment_id uuid,
    audience text NOT NULL CHECK (length(audience) BETWEEN 1 AND 255),
    super_admin_cluster_admin boolean NOT NULL DEFAULT false,
    code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    state text NOT NULL CHECK (state IN ('Open', 'Submitted', 'Approved', 'Rejected', 'Expired', 'Refused')),
    created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 255),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    submitted_at timestamptz,
    submission jsonb,
    refusal text CHECK (refusal IS NULL OR refusal ~ '^[a-z0-9-]{1,64}$'),
    decided_by text,
    decided_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((binding = 'Local') = (enrollment_id IS NULL)),
    -- The code is valid 30 minutes; a verified submission then waits at most 30 minutes for approval.
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '60 minutes'),
    CHECK ((state = 'Open') = (submitted_at IS NULL AND refusal IS NULL) OR state = 'Expired'),
    CHECK (state <> 'Refused' OR refusal IS NOT NULL),
    CHECK (state NOT IN ('Approved', 'Rejected') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND submitted_at IS NOT NULL))
  );
  -- One open or submitted request per cluster.
  CREATE UNIQUE INDEX IF NOT EXISTS native_onboarding_requests_pending ON ok_console.native_onboarding_requests
    (environment_id, tenant_id, cluster_id) WHERE state IN ('Open', 'Submitted');

  CREATE TABLE IF NOT EXISTS ok_console.native_onboarding_audit (
    event_id bigserial PRIMARY KEY,
    environment_id text NOT NULL,
    tenant_id text NOT NULL,
    cluster_id text NOT NULL,
    request_id uuid,
    profile_id uuid,
    action text NOT NULL CHECK (action IN ('OnboardingStarted', 'SubmissionAccepted', 'SubmissionRefused', 'OnboardingApproved',
      'OnboardingRejected', 'OnboardingExpired', 'ApprovalFailed', 'DisableRequested', 'ClusterDisabled')),
    detail text CHECK (detail IS NULL OR detail ~ '^[a-z0-9-]{1,64}$'),
    actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 255),
    correlation_id text,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
END
$migration$;

-- Append-only audit; the immutable identity of a profile generation.
CREATE OR REPLACE FUNCTION ok_console.native_onboarding_audit_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'native_onboarding_audit is append-only';
END
$$;
-- As 022 and 036 (independent qualification n5): fixed search_path, trigger use only.
REVOKE ALL ON FUNCTION ok_console.native_onboarding_audit_append_only() FROM PUBLIC;
DROP TRIGGER IF EXISTS native_onboarding_audit_append_only ON ok_console.native_onboarding_audit;
CREATE TRIGGER native_onboarding_audit_append_only BEFORE UPDATE OR DELETE ON ok_console.native_onboarding_audit
  FOR EACH ROW EXECUTE FUNCTION ok_console.native_onboarding_audit_append_only();

CREATE OR REPLACE FUNCTION ok_console.native_cluster_profile_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ROW(NEW.id, NEW.environment_id, NEW.tenant_id, NEW.cluster_id, NEW.cluster_name, NEW.binding, NEW.route_id, NEW.cluster_uid,
      NEW.enrollment_id, NEW.api_server, NEW.api_ca, NEW.audience, NEW.issuer_sa_uid, NEW.writer_sa_uid, NEW.super_admin_sa_uid,
      NEW.generation, NEW.request_id, NEW.approved_by, NEW.approved_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.environment_id, OLD.tenant_id, OLD.cluster_id, OLD.cluster_name, OLD.binding, OLD.route_id,
      OLD.cluster_uid, OLD.enrollment_id, OLD.api_server, OLD.api_ca, OLD.audience, OLD.issuer_sa_uid, OLD.writer_sa_uid,
      OLD.super_admin_sa_uid, OLD.generation, OLD.request_id, OLD.approved_by, OLD.approved_at) THEN
    RAISE EXCEPTION 'a native cluster profile generation is immutable';
  END IF;
  -- Active → DisablePending | Replaced; DisablePending → Disabled; Disabled and Replaced are final.
  IF NOT ((OLD.state = NEW.state) OR (OLD.state = 'Active' AND NEW.state IN ('DisablePending', 'Replaced'))
      OR (OLD.state = 'DisablePending' AND NEW.state = 'Disabled')) OR OLD.state IN ('Disabled', 'Replaced') THEN
    RAISE EXCEPTION 'invalid native cluster profile state change';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION ok_console.native_cluster_profile_immutable() FROM PUBLIC;
DROP TRIGGER IF EXISTS native_cluster_profile_immutable ON ok_console.native_cluster_profiles;
CREATE TRIGGER native_cluster_profile_immutable BEFORE UPDATE ON ok_console.native_cluster_profiles
  FOR EACH ROW EXECUTE FUNCTION ok_console.native_cluster_profile_immutable();
