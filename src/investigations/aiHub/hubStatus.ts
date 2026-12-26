import { useEffect, useState } from 'react'
import { currentHistoryOwner } from './history'
import { PRESENTATION_CONTRACT_VERSION } from '../../domain/presentationContract'

export type ServiceHealth =
  | { state: 'checking' }
  | { state: 'available'; checkedAt: string; workloads: number; recorded: boolean; live: boolean; product?: { provider: string; model: string; mode: string } }
  | { state: 'unavailable' | 'denied'; checkedAt: string }

// Probes the real investigation service through the session-bound scenario list. It proves that the Console BFF
// and its diagnostics boundary answer for this session; it does not call a model.
export function useServiceHealth(onAccessDenied: () => void, product = false) {
  const [health, setHealth] = useState<ServiceHealth>({ state: 'checking' })
  useEffect(() => {
    const controller = new AbortController()
    const owner = currentHistoryOwner()
    const obsolete = () => controller.signal.aborted || (product && currentHistoryOwner() !== owner)
    const checkedAt = () => new Date().toISOString()
    fetch('/api/console/v0/investigations/scenarios', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal })
      .then(async (response) => {
        if (obsolete()) return
        if (response.status === 401 || response.status === 403) {
          if (!product || response.status === 401) onAccessDenied()
          return setHealth({ state: 'denied', checkedAt: checkedAt() })
        }
        const payload = response.ok ? await response.json() : undefined
        const scenarios = payload?.apiVersion === PRESENTATION_CONTRACT_VERSION && payload.kind === 'InvestigationScenarioList'
          && Array.isArray(payload.data?.scenarios) ? payload.data.scenarios as { evaluation?: boolean; synthetic?: boolean; evidenceMode?: string }[] : undefined
        if (obsolete()) return
        const mode = scenarios?.[0]?.evidenceMode
        const profile = product && (mode === 'sample' || mode === 'observed') &&
          typeof payload.data.provider === 'string' && typeof payload.data.model === 'string'
          ? { mode, provider: payload.data.provider, model: payload.data.model } : undefined
        setHealth(scenarios ? {
          state: 'available', checkedAt: checkedAt(), product: profile,
          workloads: scenarios.filter((item) => item?.synthetic === true).length,
          recorded: scenarios.some((item) => item?.evaluation === true && item.evidenceMode !== 'live'),
          live: scenarios.some((item) => item?.evidenceMode === 'live'),
        } : { state: 'unavailable', checkedAt: checkedAt() })
      })
      .catch(() => { if (!obsolete()) setHealth({ state: 'unavailable', checkedAt: checkedAt() }) })
    return () => controller.abort()
  }, [onAccessDenied, product])
  return health
}

// Archived WP02 qualification of the hosted profile, replayed by the local recorded evaluation (23 Dec 2026).
export const QUALIFICATION = [
  { item: 'Diagnostics contract', detail: 'ADR-021 read-only diagnostics · OpenAPI 1.1.0', status: 'accepted', tone: 'success', source: 'recorded' },
  { item: 'Recorded cases', detail: 'Healthy, CrashLoopBackOff, ImagePullBackOff, Service without endpoints, abstention', status: '5 of 5 matched', tone: 'success', source: 'recorded' },
  { item: 'Evidence verification', detail: 'Supporting and counter-evidence checked against the target-bound capture', status: 'verified', tone: 'success', source: 'recorded' },
  { item: 'Cancellation', detail: 'Provider process stop confirmed · hosted compute cancellation not confirmed', status: 'partial', tone: 'warning', source: 'recorded' },
  { item: 'Live qualification', detail: 'Live identity, OK Shared and live cluster evidence', status: 'not started', tone: undefined, source: 'future' },
] as const
