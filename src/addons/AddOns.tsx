import { Suspense, useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import type { PlatformSnapshot } from '../domain/contracts'
import type { AddOn } from './contract'
import { addOns as registeredAddOns } from './registry'
import { addOnHref, addOnRoute } from './routes'

const subscribe = (onChange: () => void) => {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}
const currentHash = () => window.location.hash
const useSelectedAddOn = (addOns: readonly AddOn[]) => {
  const route = addOnRoute(useSyncExternalStore(subscribe, currentHash))
  const addOn = route.kind === 'add-on' ? addOns.find((item) => item.id === route.id) : undefined
  return { addOn, unknown: route.kind === 'invalid' || (route.kind === 'add-on' && !addOn) }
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

// Each session gets its own page instance: a new or replaced session remounts the page, which cancels its requests.
const sessionKeys = new WeakMap<object, number>()
let nextSessionKey = 0
const sessionKey = (session: object) => {
  let key = sessionKeys.get(session)
  if (key === undefined) { key = ++nextSessionKey; sessionKeys.set(session, key) }
  return key
}

function AddOnPage({ addOn, data, generation, session, currentSession, onSessionEnded }: {
  addOn: AddOn; data: PlatformSnapshot; generation: number; session: object; currentSession: RefObject<object | undefined>; onSessionEnded: () => void
}) {
  // A late authentication failure from an earlier session must never end the current one.
  const ended = useCallback(() => { if (currentSession.current === session) onSessionEnded() }, [currentSession, session, onSessionEnded])
  return <addOn.Page data={data} generation={generation} onSessionEnded={ended}/>
}

export function AddOns({ data, generation, session, onSessionEnded, addOns = registeredAddOns }: {
  data: PlatformSnapshot; generation: number; session: object; onSessionEnded: () => void; addOns?: readonly AddOn[]
}) {
  const { addOn, unknown } = useSelectedAddOn(addOns)
  // The session this host currently serves; none once the host is gone.
  const currentSession = useRef<object | undefined>(session)
  useEffect(() => {
    currentSession.current = session
    return () => { currentSession.current = undefined }
  }, [session])
  if (!addOn) return <AddOnsCatalog addOns={addOns} unknown={unknown}/>
  return <Suspense fallback={<p role="status">Loading {addOn.name}…</p>}>
    <AddOnPage key={`${addOn.id}:${sessionKey(session)}`} addOn={addOn} data={data} generation={generation} session={session}
      currentSession={currentSession} onSessionEnded={onSessionEnded}/>
  </Suspense>
}

// The permanent sidebar entry. The catalog is the current page; an open add-on is a location within Add-ons.
export function AddOnsNavLink({ active, icon, addOns = registeredAddOns }: { active: boolean; icon: ReactNode; addOns?: readonly AddOn[] }) {
  const { addOn } = useSelectedAddOn(addOns)
  return <a href="#/addons" aria-current={active ? addOn ? 'location' : 'page' : undefined} className={active ? 'active' : ''}>{icon}<span><strong>Add-ons</strong><small>Built-in extensions</small></span></a>
}
