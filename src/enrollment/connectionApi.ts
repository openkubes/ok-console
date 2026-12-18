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
