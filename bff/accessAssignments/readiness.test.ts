// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ACTION, READINESS, clusterReadiness, readinessOf } from './readiness.mjs'

const UID = '00000000-0000-4000-8000-000000000001'
const profile = (overrides: Record<string, unknown> = {}, root: Record<string, unknown> = {}) => ({
  clusterUid: UID, apiServer: 'https://api.shared.invalid:6443', apiCa: 'Y2E=', ...root,
  nativeIssuer: { enabled: true, clusterId: 'cluster-shared', clusterName: 'shared', audience: 'https://kubernetes.default.svc.cluster.local',
    serviceAccount: { name: 'console-issuer', uid: UID }, writer: { serviceAccount: { name: 'console-writer', uid: UID } }, ...overrides },
})
const entry = { clusterId: 'cluster-shared', clusterName: 'shared', binding: 'Outbound', clusterUid: UID }
const ok = { ready: true, expiresAt: '2026-12-31T10:00:00.000Z' }

describe('Native Access readiness (UAM-3a, ADR-052 §16)', () => {
  it('is Not set up without credentials, with the setup action', () => {
    expect(readinessOf({ entry })).toEqual({ clusterId: 'cluster-shared', clusterName: 'shared', binding: 'Outbound', state: READINESS.notSetUp,
      reasons: [{ reason: 'not-set-up' }], action: ACTION.setup })
  })
  it('is Waiting for approval while an owner submission is pending', () => {
    expect(readinessOf({ entry, pending: true })).toMatchObject({ state: 'WaitingForApproval', action: 'approve' })
  })
  it('is Ready with a ready issuer and writer, and shows the source, API server and the earliest expiry', () => {
    expect(readinessOf({ entry, profile: profile(), source: 'Console', issuer: ok, writer: { ready: true, expiresAt: '2026-12-31T09:30:00.000Z' } }))
      .toEqual({ clusterId: 'cluster-shared', clusterName: 'shared', binding: 'Outbound', source: 'Console', apiServer: 'https://api.shared.invalid:6443',
        audience: 'https://kubernetes.default.svc.cluster.local', credentialsExpireAt: '2026-12-31T09:30:00.000Z', state: 'Ready', reasons: [], action: 'none' })
  })
  it.each([
    ['expired credentials (renew)', { ready: false, reason: 'credentials-expired' }, 'renew'],
    ['missing credentials (renew)', { ready: false, reason: 'credentials-missing' }, 'renew'],
    ['an unreachable API server (egress)', { ready: false, reason: 'api-unreachable' }, 'egress'],
    ['an untrusted certificate (egress)', { ready: false, reason: 'api-untrusted' }, 'egress'],
    ['a refused credential while the token is still valid (renew)', { ready: true, reason: 'credentials-rejected' }, 'renew'],
  ])('is Degraded for %s', (_label, issuer, action) => {
    const row = readinessOf({ entry, profile: profile(), source: 'ProfileFile', issuer, writer: ok })
    expect(row).toMatchObject({ state: 'Degraded', action })
    expect(row.reasons[0]).toMatchObject({ role: 'issuer', reason: issuer.reason })
  })
  it('keeps the cause of an expired token and stays Ready when only a transient renewal failed', () => {
    expect(readinessOf({ entry, profile: profile(), source: 'Console', issuer: { ready: false, reason: 'credentials-expired', cause: 'api-unreachable' }, writer: ok }).reasons)
      .toEqual([{ role: 'issuer', reason: 'credentials-expired', cause: 'api-unreachable' }])
    expect(readinessOf({ entry, profile: profile(), source: 'Console', issuer: { ready: true, reason: 'renewal-failed' }, writer: ok }).state).toBe('Ready')
  })
  it('is Degraded and read-only without a writer, and needs the owner for a UID mismatch or an inactive registration', () => {
    expect(readinessOf({ entry, profile: profile({ writer: undefined }), source: 'ProfileFile', issuer: ok }))
      .toMatchObject({ state: 'Degraded', reasons: [{ role: 'writer', reason: 'writer-not-configured' }], action: 'renew' })
    expect(readinessOf({ entry: { ...entry, clusterUid: '00000000-0000-4000-8000-000000000002' }, profile: profile(), source: 'Console', issuer: ok, writer: ok }))
      .toMatchObject({ state: 'Degraded', reasons: [{ reason: 'cluster-uid-mismatch' }], action: 'owner' })
    expect(readinessOf({ profile: profile(), source: 'ProfileFile', issuer: ok, writer: ok }))
      .toMatchObject({ clusterId: 'cluster-shared', binding: 'Pull', state: 'Degraded', reasons: [{ reason: 'registration-inactive' }], action: 'owner' })
  })
  it('lists every activated cluster and every configured one, sorted, one row per cluster', () => {
    const profiles = new Map([['shared', profile()], ['old', profile({ clusterId: 'cluster-old', clusterName: 'old' })]])
    const rows = clusterReadiness({
      catalogue: [entry, { clusterId: 'cluster-ai', clusterName: 'ai', binding: 'Pull', clusterUid: UID }, { clusterId: 'cluster-infra', clusterName: 'infra', binding: 'Local', clusterUid: UID }],
      profiles, sourceOf: () => 'ProfileFile', issuerHealth: () => ok, writerHealth: () => ok, pendingOf: (id: string) => id === 'cluster-ai',
    })
    expect(rows.map(row => [row.clusterName, row.binding, row.state])).toEqual([
      ['ai', 'Pull', 'WaitingForApproval'], ['infra', 'Local', 'NotSetUp'], ['old', 'Pull', 'Degraded'], ['shared', 'Outbound', 'Ready']])
  })
})
