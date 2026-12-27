-- App Catalog M2 (docs/architecture/app-catalog-m2.md §10–§12): deployment records and their append-only operation
-- events. Additive and re-applicable; independent of 031. No rendered manifest, values content, Secret or token is ever
-- stored: inputs are recorded as commit, tree, chart and values digests; tokens only by their non-secret `jti`.
CREATE TABLE IF NOT EXISTS ok_console.catalog_deployments (
  id uuid PRIMARY KEY,
  installation text NOT NULL,
  tenant_id text NOT NULL,
  cluster_id text NOT NULL CHECK (length(cluster_id) BETWEEN 1 AND 80),
  cluster_uid text NOT NULL CHECK (length(cluster_uid) BETWEEN 1 AND 80),
  namespace text NOT NULL CHECK (namespace ~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'),
  release_name text NOT NULL CHECK (release_name ~ '^[a-z0-9]([-a-z0-9]{0,51}[a-z0-9])?$'),
  source_id uuid NOT NULL,
  app_name text NOT NULL CHECK (length(app_name) BETWEEN 1 AND 63),
  environment text CHECK (environment IS NULL OR length(environment) BETWEEN 1 AND 63),
  commit_sha text CHECK (commit_sha IS NULL OR commit_sha ~ '^[0-9a-f]{40}$'),
  tree_sha text CHECK (tree_sha IS NULL OR tree_sha ~ '^[0-9a-f]{40}$'),
  chart_digest text,
  values_digests jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed_chart_digest text,
  object_set_digest text,
  revision integer CHECK (revision IS NULL OR revision > 0),
  -- Recorded objects: identity (group, kind, namespace, name), apiVersion, resource, UID and Helm field manager.
  objects jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL CHECK (state IN ('Installing', 'Deployed', 'Upgrading', 'Uninstalling', 'Uninstalled', 'Failed', 'NeedsAttention')),
  claiming_operation uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state IN ('Installing', 'Upgrading', 'Uninstalling')) = (claiming_operation IS NOT NULL))
);
-- One live record per deployment identity; concurrent first installs are serialized by this index.
CREATE UNIQUE INDEX IF NOT EXISTS catalog_deployments_identity ON ok_console.catalog_deployments
  (installation, tenant_id, cluster_uid, namespace, release_name) WHERE state <> 'Uninstalled';

CREATE TABLE IF NOT EXISTS ok_console.catalog_operation_events (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  installation text NOT NULL,
  operation_id uuid NOT NULL,
  deployment_id uuid,
  tenant_id text NOT NULL,
  cluster_id text NOT NULL,
  cluster_uid text NOT NULL,
  namespace text NOT NULL,
  release_name text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('preflight_started', 'preflight_rejected', 'preflight_completed', 'operation_started',
    'anchor_created', 'token_issued', 'cleanup_required', 'anchor_deleted', 'anchor_absent', 'operation_outcome', 'interrupted', 'recheck')),
  action text NOT NULL CHECK (action IN ('install', 'upgrade', 'uninstall', 'recheck')),
  actor_id text NOT NULL,
  actor_display text NOT NULL,
  service_account text,
  service_account_uid text,
  -- Commit, tree SHA, chart digest, values paths with digests, environment, source and app. Never values content.
  inputs jsonb,
  -- The expected pending state (§11): previous revision, digests and objects; target revision, confirmed digests and
  -- the identities to create, keep and delete.
  expected jsonb,
  anchor_name text,
  anchor_uid text,
  token_jti text,
  requested_seconds integer,
  actual_seconds integer,
  revision_before integer,
  revision_after integer,
  observed jsonb,
  outcome text CHECK (outcome IS NULL OR outcome IN ('succeeded', 'aborted', 'failed', 'failed_restored', 'needs_attention')),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Z0-9_-]{1,64}$|^[a-z0-9-]{1,64}$'),
  correlation_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- The event types are kept current here as well, so a database that applied an earlier draft of 032 gets token_issued
-- (the verified token jti, journaled before the credential is used: M2 §6 step 5). Repeatable.
ALTER TABLE ok_console.catalog_operation_events DROP CONSTRAINT IF EXISTS catalog_operation_events_event_type_check;
ALTER TABLE ok_console.catalog_operation_events ADD CONSTRAINT catalog_operation_events_event_type_check CHECK (event_type IN (
    'preflight_started', 'preflight_rejected', 'preflight_completed', 'operation_started',
    'anchor_created', 'token_issued', 'cleanup_required', 'anchor_deleted', 'anchor_absent', 'operation_outcome', 'interrupted', 'recheck'));
CREATE INDEX IF NOT EXISTS catalog_operation_events_deployment ON ok_console.catalog_operation_events (deployment_id, seq);
CREATE INDEX IF NOT EXISTS catalog_operation_events_anchor ON ok_console.catalog_operation_events (event_type, anchor_name);
CREATE INDEX IF NOT EXISTS catalog_operation_events_actor ON ok_console.catalog_operation_events (installation, event_type, actor_id);

-- Append-only, also for the owner: history is built from start and outcome events and nothing is ever rewritten.
CREATE OR REPLACE FUNCTION ok_console.catalog_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'catalog operation events are append-only';
END
$$;
CREATE OR REPLACE TRIGGER catalog_operation_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON ok_console.catalog_operation_events
  FOR EACH STATEMENT EXECUTE FUNCTION ok_console.catalog_events_append_only();

REVOKE ALL ON ok_console.catalog_deployments, ok_console.catalog_operation_events FROM PUBLIC;
