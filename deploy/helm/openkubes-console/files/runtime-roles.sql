SELECT 'CREATE ROLE okdev_identity_owner NOLOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okdev_identity_owner')\gexec
SELECT 'CREATE ROLE okdev_runtime LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okdev_runtime')\gexec
ALTER ROLE okdev_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
ALTER SCHEMA ok_identity OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.accounts OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.state OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.audit OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.login_throttle OWNER TO okdev_identity_owner;
GRANT USAGE ON SCHEMA ok_console, ok_identity TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.sessions, ok_console.oidc_transactions,
  ok_console.local_access_throttle, ok_identity.login_throttle TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_identity.accounts TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_identity.state TO okdev_runtime;
GRANT INSERT ON ok_identity.audit, ok_console.authentication_audit, ok_console.local_access_audit TO okdev_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console, ok_identity TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_console.local_credential_policy TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.security_settings TO okdev_runtime;
GRANT INSERT ON ok_console.security_settings_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.cluster_enrollments, ok_console.local_gateway_credentials TO okdev_runtime;
GRANT INSERT ON ok_console.cluster_deregistration_audit, ok_console.local_gateway_audit TO okdev_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okdev_runtime;
-- Direct access assignments (022): records are updated, never deleted; the audit is append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.access_assignments TO okdev_runtime;
GRANT INSERT ON ok_console.access_assignment_audit TO okdev_runtime;
GRANT INSERT ON ok_console.access_assignment_revocation_audit TO okdev_runtime;
-- Sealed issuer custody (025): the latest renewed issuer/writer token per cluster; replaced and deleted by the Console.
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.native_issuer_custody TO okdev_runtime;
-- UAM-3a onboarding (037): Console-managed profiles and onboarding requests; append-only audit. No DELETE.
GRANT SELECT, INSERT, UPDATE ON ok_console.native_cluster_profiles, ok_console.native_onboarding_requests TO okdev_runtime;
GRANT INSERT ON ok_console.native_onboarding_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.okai_provider TO okdev_runtime;
GRANT INSERT ON ok_console.okai_provider_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.catalog_sources TO okdev_runtime;
GRANT INSERT ON ok_console.catalog_sources_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.platform_settings TO okdev_runtime;
GRANT INSERT ON ok_console.platform_settings_audit TO okdev_runtime;
-- App Catalog M2 (032): deployment records are updated, never deleted; operation events are append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.catalog_deployments TO okdev_runtime;
GRANT SELECT, INSERT ON ok_console.catalog_operation_events TO okdev_runtime;
-- UAM-1 Console access (033): directory entries and grants are updated, never deleted; the audit is append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.federated_users, ok_console.console_access_grants, ok_console.console_access_options TO okdev_runtime;
GRANT INSERT ON ok_console.console_access_audit TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_console.console_access_fence TO okdev_runtime;
GRANT USAGE ON SEQUENCE ok_console.console_access_audit_id_seq TO okdev_runtime;
-- The runtime already may lock enrollments here; owning the definer function grants it nothing more than it has.
ALTER FUNCTION ok_console.native_lock_enrollment(text, uuid, uuid, text, text, text) OWNER TO okdev_runtime;
ALTER FUNCTION ok_console.native_lock_session(text) OWNER TO okdev_runtime;
ALTER FUNCTION ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text) OWNER TO okdev_runtime;
