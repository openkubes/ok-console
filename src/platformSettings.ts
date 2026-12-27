import { useEffect, useSyncExternalStore } from 'react'

// Console v1.2.4 WP02 (F06): the Console-wide "Show Virtual Machines" setting as this browser last read it.
// Fail closed: unknown (not read yet, a failed or malformed read, signed out) means off. The server enforces the same
// rule on every VM request, so this only decides what the navigation, routes and hooks offer.
export const platformSettingsPath = '/api/console/v0/settings/platform'

export type PlatformSettings = {
  showVirtualMachines: boolean
  revision: string | null
  updatedAt: string | null
  updatedBy: string | null
  canManage: boolean
  reauthentication: 'local-totp' | 'oidc-unavailable' | null
}

export const validPlatformSettings = (value: unknown): value is PlatformSettings => {
  const data = value as PlatformSettings | undefined
  return Boolean(data && typeof data.showVirtualMachines === 'boolean' && (data.revision === null || typeof data.revision === 'string')
    && typeof data.canManage === 'boolean')
}

let showVirtualMachines = false
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export function publishVirtualMachinesVisible(value: boolean) {
  if (value === showVirtualMachines) return
  showVirtualMachines = value
  for (const listener of listeners) listener()
}

/** For module-level navigation helpers; components use useVirtualMachinesVisible. */
export const virtualMachinesVisible = () => showVirtualMachines
export const useVirtualMachinesVisible = () => useSyncExternalStore(subscribe, virtualMachinesVisible)

export async function readPlatformSettings(signal?: AbortSignal): Promise<PlatformSettings | undefined> {
  try {
    const response = await fetch(platformSettingsPath, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal })
    const data = response.ok ? (await response.json())?.data : undefined
    if (signal?.aborted) return undefined
    if (!validPlatformSettings(data)) { publishVirtualMachinesVisible(false); return undefined }
    publishVirtualMachinesVisible(data.showVirtualMachines)
    return data
  } catch {
    if (!signal?.aborted) publishVirtualMachinesVisible(false)
    return undefined
  }
}

/**
 * Keeps the setting current for a signed-in session: read at sign-in, on every background refresh (refreshKey) and
 * when the window regains focus. Without a session it is off.
 */
export function usePlatformSettings(active: boolean, refreshKey: unknown) {
  useEffect(() => {
    if (!active) { publishVirtualMachinesVisible(false); return }
    const controller = new AbortController()
    void readPlatformSettings(controller.signal)
    return () => controller.abort()
  }, [active, refreshKey])
  useEffect(() => {
    if (!active) return
    let controller: AbortController | undefined
    const reread = () => { controller?.abort(); controller = new AbortController(); void readPlatformSettings(controller.signal) }
    window.addEventListener('focus', reread)
    return () => { window.removeEventListener('focus', reread); controller?.abort() }
  }, [active])
  return useVirtualMachinesVisible()
}
