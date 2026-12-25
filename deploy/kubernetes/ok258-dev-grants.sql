-- Apply 005_local_identity.sql and 011_local_gateway.sql first as the migration owner.
-- For canonical_local=true, also apply 018, 019 and 020 first; the 018 and 019 definers are checked below. Also set
-- environment_id and tenant_id to the Console's own scope: native credentials are visible only in exactly that scope.
-- Set runtime_role to a dedicated candidate login with no inherited application or ownership role.
-- Set operator_id to the ordinary Local account UUID. The default uses a separate candidate epoch.
-- Set canonical_local=true only for the in-process canonical Local pool, using the existing canonical epoch.
\if :{?canonical_local}
\else
\set canonical_local false
\endif
\if :{?environment_id}
\else
\set environment_id ''
\endif
\if :{?tenant_id}
\else
\set tenant_id ''
\endif
-- Use the installation's UTF-8 database. Set canonical_epoch from the current canonical Console Deployment.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('ok258.canonical_local', :'canonical_local', true);
SELECT set_config('ok258.runtime_role', :'runtime_role', true);
SELECT set_config('ok258.runtime_epoch', :'runtime_epoch', true);
SELECT set_config('ok258.canonical_epoch', :'canonical_epoch', true);
SELECT set_config('ok258.environment_id', :'environment_id', true);
SELECT set_config('ok258.tenant_id', :'tenant_id', true);
DO $ok258$
DECLARE
  epoch text := current_setting('ok258.runtime_epoch');
  -- Match the JavaScript String.trim() used when reading the Console epoch.
  canonical text;
  installed text;
  shared_epoch boolean := current_setting('ok258.canonical_local')::boolean;
  candidate oid := (SELECT oid FROM pg_roles WHERE rolname = current_setting('ok258.runtime_role'));
BEGIN
  IF getdatabaseencoding() <> 'UTF8' THEN
    RAISE EXCEPTION 'The OK-258 candidate requires the installation UTF-8 database';
  END IF;
  canonical := btrim(current_setting('ok258.canonical_epoch'), array_to_string(ARRAY(
    SELECT chr(codepoint) FROM unnest(ARRAY[9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,
      8200,8201,8202,8232,8233,8239,8287,12288,65279]) AS points(codepoint)), ''));
  IF epoch !~ '^[A-Za-z0-9._-]{1,128}$' OR canonical !~ '^[A-Za-z0-9._-]{1,128}$' OR (epoch = canonical) <> shared_epoch THEN
    RAISE EXCEPTION 'The canonical epoch is only for the explicitly scoped canonical Local login';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE oid = candidate AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = candidate)
    OR has_table_privilege(candidate, 'ok_console.cluster_enrollments', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
    OR has_any_column_privilege(candidate, 'ok_console.cluster_enrollments', 'INSERT, UPDATE, REFERENCES') THEN
    RAISE EXCEPTION 'Use a dedicated unprivileged candidate login with read-only enrollment access';
  END IF;
  IF to_regprocedure('ok_console.ok258_epoch()') IS NULL THEN
    IF NOT shared_epoch AND (EXISTS (SELECT 1 FROM ok_console.sessions WHERE deployment_epoch = epoch)
      OR EXISTS (SELECT 1 FROM ok_console.oidc_transactions WHERE deployment_epoch = epoch)) THEN
      RAISE EXCEPTION 'The candidate session epoch already has authentication rows';
    END IF;
    EXECUTE format('CREATE FUNCTION ok_console.ok258_epoch() RETURNS text LANGUAGE sql IMMUTABLE AS %L', format('SELECT %L::text', epoch));
  ELSE
    EXECUTE 'SELECT ok_console.ok258_epoch()' INTO installed;
    IF installed IS DISTINCT FROM epoch THEN
      IF NOT shared_epoch OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usesysid=candidate)
        OR EXISTS (SELECT 1 FROM ok_console.sessions WHERE deployment_epoch=installed AND revoked_at IS NULL
          AND LEAST(absolute_expires_at,idle_expires_at)>clock_timestamp()) THEN
        RAISE EXCEPTION 'Retire the dedicated candidate login and its leases before changing its epoch';
      END IF;
      EXECUTE format('CREATE OR REPLACE FUNCTION ok_console.ok258_epoch() RETURNS text LANGUAGE sql IMMUTABLE AS %L', format('SELECT %L::text', epoch));
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid IN (
     'ok_console.sessions'::regclass, 'ok_console.oidc_transactions'::regclass,
     'ok_console.local_gateway_tokens'::regclass, 'ok_console.local_gateway_credentials'::regclass,
     'ok_identity.accounts'::regclass)
     AND (polname NOT IN ('ok258_existing_roles', 'ok258_candidate')
       OR (polname = 'ok258_candidate' AND polroles IS DISTINCT FROM ARRAY[candidate]))) THEN
    RAISE EXCEPTION 'Review existing authentication row policies before installing OK-258';
  END IF;
  -- Native issuance locks its enrollment row and an OIDC session row only through the 023 and 019 definer functions:
  -- SECURITY DEFINER with the pinned search path, owned by neither a superuser nor this login, never executable by PUBLIC.
  IF shared_epoch AND (SELECT count(*) FROM unnest(ARRAY['ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text)',
      'ok_console.native_lock_session(text)']) AS signature JOIN pg_proc p ON p.oid = to_regprocedure(signature)
      JOIN pg_roles o ON o.oid = p.proowner
      WHERE p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND NOT o.rolsuper AND NOT o.rolbypassrls
        AND p.proowner <> candidate AND NOT has_function_privilege('public', p.oid, 'EXECUTE')) <> 2 THEN
    RAISE EXCEPTION 'Apply 019 and 023 and review their definers before granting them';
  END IF;
  IF shared_epoch AND (current_setting('ok258.environment_id') !~ '^[A-Za-z0-9._-]{1,128}$'
      OR current_setting('ok258.tenant_id') !~ '^[A-Za-z0-9._-]{1,128}$') THEN
    RAISE EXCEPTION 'Set environment_id and tenant_id to the Console installation scope';
  END IF;
  -- The scope of pre-020 native credentials is unknown and never guessed: they must be revoked (or expire) first.
  IF shared_epoch AND EXISTS (SELECT 1 FROM ok_console.local_gateway_credentials WHERE kind = 'native'
      AND (environment_id IS NULL OR tenant_id IS NULL) AND native_state <> 'Revoked'
      AND (expires_at IS NULL OR expires_at > clock_timestamp())) THEN
    RAISE EXCEPTION 'Revoke native credentials without a recorded scope before installing the canonical policy';
  END IF;
END;
$ok258$;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.sessions;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.sessions;
CREATE POLICY ok258_existing_roles ON ok_console.sessions USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.sessions TO :"runtime_role" USING (
  deployment_epoch = ok_console.ok258_epoch() AND (NOT :'canonical_local'::boolean OR
    (authentication_method='Local' AND split_part(authorization_revision, ':', 2)=:'operator_id')));
ALTER TABLE ok_console.sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.oidc_transactions;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.oidc_transactions;
CREATE POLICY ok258_existing_roles ON ok_console.oidc_transactions USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.oidc_transactions TO :"runtime_role"
  USING (NOT :'canonical_local'::boolean AND deployment_epoch = ok_console.ok258_epoch());
ALTER TABLE ok_console.oidc_transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_identity.accounts;
DROP POLICY IF EXISTS ok258_candidate ON ok_identity.accounts;
CREATE POLICY ok258_existing_roles ON ok_identity.accounts USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_identity.accounts TO :"runtime_role" USING (id = :'operator_id'::uuid AND NOT administrator) WITH CHECK (false);
ALTER TABLE ok_identity.accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.local_gateway_tokens;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.local_gateway_tokens;
CREATE POLICY ok258_existing_roles ON ok_console.local_gateway_tokens USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.local_gateway_tokens TO :"runtime_role" USING (EXISTS (
  SELECT 1 FROM ok_console.sessions WHERE sessions.session_digest = local_gateway_tokens.session_digest
    AND sessions.deployment_epoch = ok_console.ok258_epoch() AND sessions.authentication_method = 'Local'
));
ALTER TABLE ok_console.local_gateway_tokens ENABLE ROW LEVEL SECURITY;

-- OK-261: session-independent credentials. The candidate sees only the approved operator's credentials. The canonical
-- login (ADR-046, RC.49) instead sees the operator's Gateway credentials and every native credential recorded in exactly
-- its environment and tenant (020 makes that scope immutable). Account and cluster separation within that scope are
-- enforced by the Console (session subject, profile cluster).
DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.local_gateway_credentials;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.local_gateway_credentials;
CREATE POLICY ok258_existing_roles ON ok_console.local_gateway_credentials USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.local_gateway_credentials TO :"runtime_role"
  USING ((account_id = :'operator_id'::uuid AND (NOT :'canonical_local'::boolean OR kind = 'gateway'))
    OR (:'canonical_local'::boolean AND kind = 'native' AND environment_id = :'environment_id' AND tenant_id = :'tenant_id'))
  WITH CHECK ((account_id = :'operator_id'::uuid AND (NOT :'canonical_local'::boolean OR kind = 'gateway'))
    OR (:'canonical_local'::boolean AND kind = 'native' AND environment_id = :'environment_id' AND tenant_id = :'tenant_id'));
ALTER TABLE ok_console.local_gateway_credentials ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS ok_identity.ok258_login_throttle (LIKE ok_identity.login_throttle INCLUDING ALL);
GRANT USAGE ON SCHEMA ok_console, ok_identity TO :"runtime_role";
GRANT SELECT ON ok_console.cluster_enrollments TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.sessions TO :"runtime_role";
\if :canonical_local
REVOKE ALL ON ok_console.oidc_transactions FROM :"runtime_role";
-- Native issuance (ADR-046): the shared enrollment row lock of a Pull or Outbound enrollment with its pin (023), without
-- UPDATE on enrollments.
GRANT EXECUTE ON FUNCTION ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text) TO :"runtime_role";
-- Native issuance for OIDC Developers: the shared lock of their active OIDC session, without seeing any session row.
GRANT EXECUTE ON FUNCTION ok_console.native_lock_session(text) TO :"runtime_role";
\else
GRANT SELECT, INSERT, DELETE ON ok_console.oidc_transactions TO :"runtime_role";
\endif
GRANT INSERT ON ok_console.authentication_audit TO :"runtime_role";
GRANT SELECT ON ok_identity.accounts, ok_identity.state TO :"runtime_role";
-- PostgreSQL requires UPDATE on a column for the login transaction's SELECT FOR SHARE.
GRANT UPDATE (revision) ON ok_identity.accounts TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_identity.ok258_login_throttle TO :"runtime_role";
GRANT INSERT ON ok_identity.audit, ok_console.local_gateway_audit TO :"runtime_role";
GRANT USAGE ON SEQUENCE ok_identity.audit_event_id_seq, ok_console.authentication_audit_event_id_seq TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_tokens TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_credentials TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.native_issuer_custody TO :"runtime_role";
GRANT SELECT ON ok_console.local_credential_policy TO :"runtime_role";
COMMIT;
