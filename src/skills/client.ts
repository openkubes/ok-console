import { csrfToken } from '../auth/authClient'
import type { Catalog, Operation, Result } from '../../contracts/skills/v0alpha1'

/** A refused or failed skills request: the HTTP status and the server's correlation ID, never a reason. */
export class SkillsRequestError extends Error {
  readonly status: number
  readonly correlationId: string | null
  constructor(status: number, correlationId: string | null) {
    super('Skills request refused')
    this.status = status
    this.correlationId = correlationId
  }
}

async function request<T>(path: string, signal: AbortSignal, body?: Operation): Promise<T> {
  const response = await fetch('/api/console/v0/skills/' + path, {
    signal, cache: 'no-store', credentials: 'same-origin',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(document.cookie) ?? '' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    const id = response.headers.get('X-Correlation-ID')
    throw new SkillsRequestError(response.status, id && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : null)
  }
  return response.json()
}

export const skillsClient = {
  catalog: (signal: AbortSignal) => request<Catalog>('catalog', signal),
  run: (operation: Operation, signal: AbortSignal) => request<Result>('runs', signal, operation),
}
