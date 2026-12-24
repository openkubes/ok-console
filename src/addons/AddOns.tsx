import { Suspense, useSyncExternalStore, type ReactNode } from 'react'
import type { AddOn } from './contract'
import { addOns as registeredAddOns } from './registry'
import { addOnHref, selectedAddOnId } from './routes'

const subscribe = (onChange: () => void) => {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}
const currentHash = () => window.location.hash
const useSelectedAddOn = (addOns: readonly AddOn[]) => {
  const id = selectedAddOnId(useSyncExternalStore(subscribe, currentHash))
  return { id, addOn: id === undefined ? undefined : addOns.find((item) => item.id === id) }
}

function AddOnsCatalog({ addOns, unknown }: { addOns: readonly AddOn[]; unknown: boolean }) {
  return <>
    <header className="page-title"><div><span className="eyebrow">Console</span><h1>Add-ons</h1><p>Add-ons are built into this Console release by OpenKubes. They show only data that the Console server releases to your session.</p></div></header>
    {unknown && <p role="status">This add-on is not part of this Console release.</p>}
    {addOns.length === 0
      ? <div className="empty-state"><h2>No add-ons available</h2><p>This Console release includes no add-ons.</p></div>
      : <section className="capability-grid" aria-label="Available add-ons">{addOns.map((addOn) =>
        <article className="capability-card" key={addOn.id}>
          <h2>{addOn.name}</h2>
          <p>{addOn.description}</p>
          <dl><div><dt>Source</dt><dd>Built-in</dd></div><div><dt>Permission</dt><dd>{addOn.requiredPermission}</dd></div></dl>
          <footer><a className="text-button" href={addOnHref(addOn.id)}>Open {addOn.name}</a></footer>
        </article>)}
      </section>}
  </>
}

export function AddOns({ onSessionEnded, addOns = registeredAddOns }: { onSessionEnded: () => void; addOns?: readonly AddOn[] }) {
  const { id, addOn } = useSelectedAddOn(addOns)
  if (!addOn) return <AddOnsCatalog addOns={addOns} unknown={id !== undefined}/>
  return <Suspense fallback={<p role="status">Loading {addOn.name}…</p>}><addOn.Page key={addOn.id} onSessionEnded={onSessionEnded}/></Suspense>
}

// The permanent sidebar entry. The catalog is the current page; an open add-on is a location within Add-ons.
export function AddOnsNavLink({ active, icon, addOns = registeredAddOns }: { active: boolean; icon: ReactNode; addOns?: readonly AddOn[] }) {
  const { addOn } = useSelectedAddOn(addOns)
  return <a href="#/addons" aria-current={active ? addOn ? 'location' : 'page' : undefined} className={active ? 'active' : ''}>{icon}<span><strong>Add-ons</strong><small>Built-in extensions</small></span></a>
}
