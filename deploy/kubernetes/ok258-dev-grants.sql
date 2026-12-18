-- Apply 005_local_identity.sql and 011_local_gateway.sql first as the migration owner.
-- Set runtime_role to the installation's existing restricted Console role.
BEGIN;
GRANT USAGE ON SCHEMA ok_identity TO :"runtime_role";
GRANT SELECT ON ok_identity.accounts, ok_identity.state TO :"runtime_role";
-- PostgreSQL requires UPDATE on a column for the login transaction's SELECT FOR SHARE.
GRANT UPDATE (revision) ON ok_identity.accounts TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_identity.login_throttle TO :"runtime_role";
GRANT INSERT ON ok_identity.audit, ok_console.local_gateway_audit TO :"runtime_role";
GRANT USAGE ON SEQUENCE ok_identity.audit_event_id_seq TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_tokens TO :"runtime_role";
COMMIT;
