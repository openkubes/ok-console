import { useEffect, useState } from 'react'

export type Target = { clusterId: string, namespaces: string[] }

/** The reader's own clusters and namespaces with personal access; null while loading, [] without lifecycle or access. */
export function useTargets(onSessionEnded: () => void) {
  const [targets, setTargets] = useState<Target[] | null>(null)
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    let active = true
    fetch('/api/console/v0/catalog/deployments/targets', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(async response => {
        if (response.status === 401) onSessionEnded()
        if (!response.ok) throw new Error('unavailable')
        return (await response.json()).data as { targets: Target[] }
      }).then(data => { if (active) { setTargets(data.targets); setAvailable(true) } },
      () => { if (active) { setTargets([]); setAvailable(false) } })
    return () => { active = false }
  }, [onSessionEnded])
  return { targets, available }
}
