-- Apply 005_local_identity.sql and 011_local_gateway.sql first as the migration owner.
-- Set runtime_role to a dedicated candidate login with no inherited application or ownership role.
-- Set runtime_epoch to the candidate-only session epoch and operator_id to the ordinary Local account UUID.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('ok258.runtime_role', :'runtime_role', true);
DO $ok258$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid IN (
     'ok_console.sessions'::regclass, 'ok_console.oidc_transactions'::regclass,
     'ok_console.local_gateway_tokens'::regclass, 'ok_identity.accounts'::regclass)
     AND (polname NOT IN ('ok258_existing_roles', 'ok258_candidate')
       OR (polname = 'ok258_candidate' AND polroles IS DISTINCT FROM ARRAY[
         (SELECT oid FROM pg_roles WHERE rolname = current_setting('ok258.runtime_role'))]))) THEN
    RAISE EXCEPTION 'Review existing authentication row policies before installing OK-258';
  END IF;
END;
$ok258$;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.sessions;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.sessions;
CREATE POLICY ok258_existing_roles ON ok_console.sessions USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.sessions TO :"runtime_role" USING (deployment_epoch = :'runtime_epoch');
ALTER TABLE ok_console.sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.oidc_transactions;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.oidc_transactions;
CREATE POLICY ok258_existing_roles ON ok_console.oidc_transactions USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.oidc_transactions TO :"runtime_role" USING (deployment_epoch = :'runtime_epoch');
ALTER TABLE ok_console.oidc_transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_identity.accounts;
DROP POLICY IF EXISTS ok258_candidate ON ok_identity.accounts;
CREATE POLICY ok258_existing_roles ON ok_identity.accounts USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_identity.accounts TO :"runtime_role" USING (id = :'operator_id'::uuid AND NOT administrator);
ALTER TABLE ok_identity.accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ok258_existing_roles ON ok_console.local_gateway_tokens;
DROP POLICY IF EXISTS ok258_candidate ON ok_console.local_gateway_tokens;
CREATE POLICY ok258_existing_roles ON ok_console.local_gateway_tokens USING (current_user <> :'runtime_role');
CREATE POLICY ok258_candidate ON ok_console.local_gateway_tokens TO :"runtime_role" USING (EXISTS (
  SELECT 1 FROM ok_console.sessions WHERE sessions.session_digest = local_gateway_tokens.session_digest
    AND sessions.deployment_epoch = :'runtime_epoch' AND sessions.authentication_method = 'Local'
));
ALTER TABLE ok_console.local_gateway_tokens ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS ok_identity.ok258_login_throttle (LIKE ok_identity.login_throttle INCLUDING ALL);
GRANT USAGE ON SCHEMA ok_console, ok_identity TO :"runtime_role";
GRANT SELECT ON ok_console.cluster_enrollments TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.sessions TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON ok_console.oidc_transactions TO :"runtime_role";
GRANT INSERT ON ok_console.authentication_audit TO :"runtime_role";
GRANT SELECT ON ok_identity.accounts, ok_identity.state TO :"runtime_role";
-- PostgreSQL requires UPDATE on a column for the login transaction's SELECT FOR SHARE.
GRANT UPDATE (revision) ON ok_identity.accounts TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_identity.ok258_login_throttle TO :"runtime_role";
GRANT INSERT ON ok_identity.audit, ok_console.local_gateway_audit TO :"runtime_role";
GRANT USAGE ON SEQUENCE ok_identity.audit_event_id_seq, ok_console.authentication_audit_event_id_seq TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_tokens TO :"runtime_role";
COMMIT;
