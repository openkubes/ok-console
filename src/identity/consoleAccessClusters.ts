import { LocalUsersError } from './localUsersClient'

export type ConsoleAccessCluster = { id: string, name: string }

export const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

/** The activated clusters this Super Admin sees (Local, Pull and Outbound alike), from the read-only cluster list. */
export const loadActivatedClusters = async (fetcher: typeof fetch = window.fetch.bind(window)): Promise<ConsoleAccessCluster[]> => {
  const response = await fetcher('/api/console/v0/clusters', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
  if (!response.ok) throw new LocalUsersError(response.status === 401 ? 'Your session ended. Sign in again.' : 'The cluster list is unavailable.', response.status)
  const body = await response.json() as { data?: { items?: Array<{ id?: unknown, name?: unknown }> } }
  return (body.data?.items ?? []).flatMap(item => typeof item.id === 'string' ? [{ id: item.id, name: typeof item.name === 'string' ? item.name : item.id }] : [])
}

export const parseNamespaces = (text: string) => [...new Set(text.split(/[\s,]+/).map(item => item.trim()).filter(Boolean))].sort()

