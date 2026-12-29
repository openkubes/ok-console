import { csrfToken } from '../auth/authClient'
import type { Catalog, Operation, Result } from '../../contracts/skills/v0alpha1'

async function request<T>(path: string, signal: AbortSignal, body?: Operation): Promise<T> {
  const response = await fetch('/api/console/v0/skills/' + path, {
    signal, cache: 'no-store', credentials: 'same-origin',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(document.cookie) ?? '' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error('Request refused')
  return response.json()
}

export const skillsClient = {
  catalog: (signal: AbortSignal) => request<Catalog>('catalog', signal),
  run: (operation: Operation, signal: AbortSignal) => request<Result>('runs', signal, operation),
}
