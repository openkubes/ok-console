// OK-214 S1 credential inventory: one metadata projection for self-service and administrators. The token and its
// digest are never selected, so neither can reach a response, a log or the browser.
export const CREDENTIAL_COLUMNS = 'grant_id, label, issued_at, expires_at, last_used_at, revoked_at, revoke_reason, revision, kind, native_state'
/** OK-262: an optional, human-readable label set at download, e.g. the workstation. */
export const CREDENTIAL_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/
export const DEFAULT_MAX_ACTIVE_CREDENTIALS = 5
export const CREDENTIAL_LIST_LIMIT = 50
export const GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const iso = value => value === null || value === undefined ? null : new Date(value).toISOString()

/**
 * A credential's state as the gateway would judge it now. `revision` is the current access-profile revision when known:
 * a credential bound to an earlier revision is denied at use, so it is reported Inactive rather than Active.
 */
export function credentialView(row, { revision, now = Date.now() } = {}) {
  const expiresAt = iso(row.expires_at)
  // Native credentials (ADR-046 two-role access) are valid in Kubernetes until their anchor deletion is confirmed.
  const native = row.kind === 'native'
  // Revoked is reported only once anchor deletion is confirmed; CleanupRequired awaits an administrator.
  const state = native && row.native_state === 'RevokePending' ? 'RevocationPending'
    : native && row.native_state === 'CleanupRequired' ? 'CleanupRequired'
    : native && row.native_state === 'Starting' ? 'Pending'
    : row.revoked_at ? (row.revoke_reason === 'Replaced' ? 'Replaced' : 'Revoked')
    : expiresAt !== null && Date.parse(expiresAt) <= now ? 'Expired'
      : !native && revision !== undefined && row.revision !== revision ? 'Inactive'
        : 'Active'
  return {
    grantId: row.grant_id,
    ...(row.label ? { label: row.label } : {}),
    issuedAt: iso(row.issued_at),
    expiresAt,
    ...(row.last_used_at ? { lastUsedAt: iso(row.last_used_at) } : {}),
    ...(row.revoked_at ? { revokedAt: iso(row.revoked_at) } : {}),
    state,
    ...(native ? { kind: 'native' } : {}),
  }
}
