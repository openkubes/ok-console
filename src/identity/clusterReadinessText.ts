// UAM-3a (ADR-Platform-052 §16): plain-language sentences for the stable Native Access readiness reason codes.
const ROLE_TEXT = { issuer: 'Issuer', writer: 'Writer' } as const
export const READINESS_REASONS: Record<string, string> = {
  'not-set-up': 'Native Access is not set up on this cluster yet.',
  'waiting-for-approval': 'The cluster owner submitted credentials; a Super Admin must review and approve them.',
  'writer-not-configured': 'No Console writer is configured, so access cannot be granted or removed here (read-only).',
  'registration-inactive': 'The cluster registration is no longer active.',
  'cluster-uid-mismatch': 'The credentials belong to another cluster than the one registered under this name.',
  'profile-disabled': 'Native Access is disabled for this cluster in its profile.',
  'waiting-for-owner': 'Onboarding started: waiting for the cluster owner to run the script.',
  'disable-pending': 'Disabling: nothing new is issued; the Console is confirming that every access and kubeconfig is removed.',
  starting: 'starting',
  'credentials-missing': 'no credentials were provided',
  'credentials-expired': 'its credentials expired; they must be renewed by the cluster owner',
  'credentials-invalid': 'its credentials do not match this cluster’s identity, audience or lifetime',
  'credentials-rejected': 'the cluster rejected its credentials (the access setup may have been removed or replaced)',
  'api-unreachable': 'the Console cannot reach the cluster’s API server',
  'api-untrusted': 'the API server’s certificate does not match the pinned CA',
  'renewal-failed': 'credential renewal failed',
  stopped: 'stopped',
}
const CAUSE_TEXT: Record<string, string> = {
  'api-unreachable': 'the API server was unreachable', 'api-untrusted': 'the API server certificate did not match',
  'credentials-rejected': 'the cluster rejected the credentials', 'renewal-failed': 'renewal failed',
}
export const reasonSentence = (item: { reason: string, role?: 'issuer' | 'writer', cause?: string }) => {
  const text = READINESS_REASONS[item.reason] ?? item.reason
  const cause = item.cause ? ` (${CAUSE_TEXT[item.cause] ?? item.cause})` : ''
  return item.role ? `${ROLE_TEXT[item.role]}: ${text}${cause}.` : text
}

