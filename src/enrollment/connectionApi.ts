import { useEffect, useState } from 'react'
import { csrfToken } from '../auth/authClient'

export const enrollmentPath = '/api/console/v0/enrollment'

export type DeregisterTarget = { clusterId: string; intent: string } & (
  { routeId: string } | { method: 'Outbound'; clusterName: string; environmentId: string }
)

export async function changeEnrollment(operation: 'POST' | 'DELETE', input: object) {
  const csrf = csrfToken(document.cookie)
  if (!csrf) throw new Error('Sign in again before changing a cluster connection.')
  return fetch(enrollmentPath, {
    method: operation, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(input), signal: AbortSignal.timeout(8000),
  })
}

/**
 * Whether this session may register clusters: the enrollment options request is authorized with clusters.register
 * on the server. Fail closed: hidden until the server answers 200, and on any error. Presentation only; the server
 * still refuses registration to everyone else.
 */
export function useCanRegister(enabled: boolean, sessionKey: string | undefined) {
  const [allowed, setAllowed] = useState<{ key: string, value: boolean }>()
  useEffect(() => {
    if (!enabled || !sessionKey) return
    const controller = new AbortController()
    fetch(enrollmentPath, { signal: controller.signal, credentials: 'same-origin' })
      .then(response => setAllowed({ key: sessionKey, value: response.ok }), () => setAllowed({ key: sessionKey, value: false }))
    return () => controller.abort()
  }, [enabled, sessionKey])
  return Boolean(enabled && sessionKey && allowed?.key === sessionKey && allowed.value)
}
