-- ADR-046 amendment (two-role access), RC.49: native issuance for OIDC Developers on the canonical split role model.
-- Additive; apply with the migration identity after 018. Issuance must hold the requesting session row FOR SHARE while
-- it commits Issued, so that a concurrent logout, expiry or revocation serializes with delivery. The canonical Local
-- login's row security shows it only the Local operator's sessions, so it cannot see or lock an OIDC Developer's
-- session. This function takes exactly that one shared row lock with its owner's privileges, for one active OIDC
-- session identified by its digest (the SHA-256 of the session secret), and returns only whether it matched: no row
-- data, no writes. Local sessions are not reachable through it. The lock lasts until the caller's transaction ends.
-- Its owner is the role that applies this migration: on Shared DEV ok_console, the non-superuser Console login that
-- already reads and updates sessions (the table itself stays owned by postgres), never a superuser. EXECUTE is granted per deployment to the one login that issues native credentials, never PUBLIC.
--
-- One DO statement creates the function and revokes PUBLIC's default EXECUTE atomically, even outside a transaction.
-- Re-applying it replaces only the body and keeps the owner and grants.
DO $migration$
BEGIN
  CREATE OR REPLACE FUNCTION ok_console.native_lock_session(session text)
    RETURNS boolean
    LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
  AS $function$
    SELECT count(*) = 1 FROM (
      SELECT 1 FROM ok_console.sessions
      WHERE session_digest = session AND authentication_method = 'OIDC' AND revoked_at IS NULL
        AND idle_expires_at > clock_timestamp() AND absolute_expires_at > clock_timestamp()
      FOR SHARE
    ) AS locked
  $function$;
  REVOKE ALL ON FUNCTION ok_console.native_lock_session(text) FROM PUBLIC;
END
$migration$;
