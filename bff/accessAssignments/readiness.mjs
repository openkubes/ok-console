// UAM-3a (ADR-Platform-052 §16): Native Access readiness of every activated cluster. One pure function: the cluster's
// catalogue entry (Local Cluster or activated Pull/Outbound registration), its credential source (profile file or
// Console-managed), the health of its issuer and writer, and a pending onboarding decide the state the Super Admin sees
// and the next action. Never a token, claim value, Kubernetes message or address beyond the profile's API server.
import { ISSUER_HEALTH } from '../nativeAccess/issuer.mjs'

export const READINESS = Object.freeze({
  ready: 'Ready', notSetUp: 'NotSetUp', waiting: 'WaitingForApproval', degraded: 'Degraded',
})

// Stable reason codes (shown with a sentence in the UI). Credential reasons reuse the issuer health codes.
export const REASON = Object.freeze({
  notSetUp: 'not-set-up', waiting: 'waiting-for-approval', writerNotConfigured: 'writer-not-configured',
  registrationInactive: 'registration-inactive', uidMismatch: 'cluster-uid-mismatch', disabled: 'profile-disabled',
  waitingForOwner: 'waiting-for-owner', disablePending: 'disable-pending',
})

// The next action a Super Admin (or the cluster owner, or the operator) takes. `setup` and `renew` start the attended
// onboarding; `egress` means the operator must allow the Console to reach the API server (the Console never changes
// network policy); `owner` means only the cluster owner can fix it (for example re-applying the access setup).
export const ACTION = Object.freeze({ setup: 'setup', renew: 'renew', approve: 'approve', egress: 'egress', owner: 'owner', none: 'none' })

const CREDENTIAL_REASONS = new Set([ISSUER_HEALTH.missing, ISSUER_HEALTH.expired, ISSUER_HEALTH.invalid, ISSUER_HEALTH.rejected])
const NETWORK_REASONS = new Set([ISSUER_HEALTH.unreachable, ISSUER_HEALTH.untrusted])

const actionFor = (reason) => NETWORK_REASONS.has(reason) ? ACTION.egress
  : CREDENTIAL_REASONS.has(reason) ? ACTION.renew
    : reason === ISSUER_HEALTH.failed ? ACTION.owner : ACTION.none

// One role (issuer or writer): problems as [{ role, reason, cause? }]. A ready identity whose last renewal was refused
// with 401 (its ServiceAccount deleted or replaced by the owner) is not usable either.
const problemsOf = (role, health) => {
  if (!health) return [{ role, reason: ISSUER_HEALTH.starting }]
  if (health.ready && health.reason !== ISSUER_HEALTH.rejected) return []
  const reason = health.ready ? ISSUER_HEALTH.rejected : health.reason ?? ISSUER_HEALTH.failed
  return [{ role, reason, ...(health.cause ? { cause: health.cause } : {}) }]
}

/**
 * entry: the catalogue entry ({ clusterId, clusterName, binding: 'Local'|'Pull'|'Outbound', clusterUid }) or undefined
 * when a profile names a cluster that is not activated. profile: the loaded profile or undefined. source:
 * 'ProfileFile' | 'Console'. issuer, writer: health() results (undefined: not started). pending: a pending onboarding.
 */
export function readinessOf({ entry, profile, source, issuer, writer, pending: onboarding }) {
  const native = profile?.nativeIssuer
  // A started onboarding (code issued, owner script not submitted yet) is shown with the current state; a verified
  // submission waits for approval.
  const pending = onboarding?.state === 'WaitingForOwner' ? undefined : onboarding
  const started = onboarding?.state === 'WaitingForOwner' ? [{ reason: REASON.waitingForOwner, until: onboarding.expiresAt }] : []
  const withOnboarding = view => onboarding ? { ...view, onboarding } : view
  const base = {
    clusterId: entry?.clusterId ?? native?.clusterId,
    clusterName: entry?.clusterName ?? native?.clusterName,
    binding: entry?.binding ?? (native?.local ? 'Local' : native?.outbound ? 'Outbound' : 'Pull'),
    ...(native ? { source, apiServer: profile.apiServer } : {}),
    ...(native?.audience ? { audience: native.audience } : {}),
  }
  if (!native) {
    if (pending) return withOnboarding({ ...base, state: READINESS.waiting, reasons: [{ reason: REASON.waiting }], action: ACTION.approve })
    return withOnboarding({ ...base, state: READINESS.notSetUp, reasons: [...started, { reason: REASON.notSetUp }], action: started.length ? ACTION.none : ACTION.setup })
  }
  // Disable requested: nothing new is issued or assigned; removals are being confirmed.
  if (native.disabling) return { ...base, state: READINESS.degraded, reasons: [{ reason: REASON.disablePending }], action: ACTION.none }
  const problems = []
  if (!native.enabled) problems.push({ reason: REASON.disabled })
  if (!entry) problems.push({ reason: REASON.registrationInactive })
  else if (entry.clusterUid && profile.clusterUid !== entry.clusterUid) problems.push({ reason: REASON.uidMismatch })
  problems.push(...problemsOf('issuer', issuer))
  if (!native.writer) problems.push({ role: 'writer', reason: REASON.writerNotConfigured })
  else problems.push(...problemsOf('writer', writer))
  const expiresAt = [issuer?.expiresAt, writer?.expiresAt].filter(Boolean).sort()[0]
  const view = { ...base, ...(expiresAt ? { credentialsExpireAt: expiresAt } : {}) }
  if (!problems.length && !pending) return withOnboarding({ ...view, state: READINESS.ready, reasons: started, action: ACTION.none })
  // A pending renewal is shown with the problem it fixes.
  if (pending) return withOnboarding({ ...view, state: READINESS.waiting, reasons: [{ reason: REASON.waiting }, ...problems], action: ACTION.approve })
  const action = problems.some(item => [REASON.registrationInactive, REASON.uidMismatch].includes(item.reason)) ? ACTION.owner
    : problems.some(item => item.reason === REASON.writerNotConfigured) ? ACTION.renew
      : problems.map(item => actionFor(item.reason)).find(item => item !== ACTION.none) ?? ACTION.none
  return withOnboarding({ ...view, state: READINESS.degraded, reasons: [...started, ...problems], action: started.length ? ACTION.none : action })
}

/**
 * Every activated cluster with its readiness, plus profile-configured clusters that are not activated (Degraded,
 * registration inactive). Sorted by name; one row per cluster ID.
 */
export function clusterReadiness({ catalogue, profiles, sourceOf, issuerHealth, writerHealth, pendingOf }) {
  const rows = new Map()
  const profileOf = new Map([...profiles.values()].filter(profile => profile.nativeIssuer).map(profile => [profile.nativeIssuer.clusterId, profile]))
  for (const entry of catalogue) {
    const profile = profileOf.get(entry.clusterId)
    rows.set(entry.clusterId, readinessOf({ entry, profile, source: profile ? sourceOf(profile) : undefined,
      issuer: profile ? issuerHealth(entry.clusterId) : undefined, writer: profile ? writerHealth(entry.clusterId) : undefined,
      pending: pendingOf(entry.clusterId) }))
  }
  for (const [clusterId, profile] of profileOf) {
    if (rows.has(clusterId)) continue
    rows.set(clusterId, readinessOf({ profile, source: sourceOf(profile), issuer: issuerHealth(clusterId), writer: writerHealth(clusterId),
      pending: pendingOf(clusterId) }))
  }
  return [...rows.values()].sort((a, b) => String(a.clusterName).localeCompare(String(b.clusterName)))
}
