import { Suspense, useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import type { PlatformSnapshot } from '../domain/contracts'
import type { AddOn } from './contract'
import { addOns as registeredAddOns } from './registry'
import { addOnHref, addOnRoute } from './routes'
import { PageHeader } from '../ui/PageHeader'
import { StateMessage } from '../ui/StateMessage'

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

const AddOnIcon = () => <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M12 2 3 7v10l9 5 9-5V7z"/><path d="m3 7 9 5 9-5M12 12v10"/></svg>

// One card for every catalog entry: the registry decides what is listed, the card only presents the contract fields.
export function AddOnCard({ addOn }: { addOn: AddOn }) {
  return <article className="capability-card addon-card" aria-labelledby={`addon-${addOn.id}`}>
    <header className="addon-card-head"><span className="addon-card-icon"><AddOnIcon/></span>
      {addOn.maturity && <span className={`addon-maturity addon-maturity-${addOn.maturity.toLowerCase()}`}>{addOn.maturity}</span>}</header>
    <h2 id={`addon-${addOn.id}`}>{addOn.name}</h2>
    <p>{addOn.description}</p>
    {addOn.capabilities?.length ? <ul className="addon-tags" aria-label={`${addOn.name} shows`}>{addOn.capabilities.slice(0, 4).map(tag => <li key={tag}>{tag}</li>)}</ul> : null}
    <dl><div><dt>Source</dt><dd>Built-in</dd></div><div><dt>Permission</dt><dd>{addOn.requiredPermission}</dd></div></dl>
    <footer><a className="text-button" href={addOnHref(addOn.id)}>Open {addOn.name}</a></footer>
  </article>
}

function AddOnsCatalog({ addOns, unknown }: { addOns: readonly AddOn[]; unknown: boolean }) {
  return <>
    <PageHeader eyebrow="Extensions" title="Add-ons" description="Add-ons are built into this Console release by OpenKubes. They show only data you have access to."/>
    {unknown && <p role="status">This add-on is not part of this Console release.</p>}
    {addOns.length === 0
      ? <StateMessage kind="empty" title="No add-ons available">This Console release includes no add-ons.</StateMessage>
      : <section className="capability-grid addon-grid" aria-label="Available add-ons">{addOns.map((addOn) => <AddOnCard key={addOn.id} addOn={addOn}/>)}</section>}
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
  return <>
    <a className="back-button addon-back" href="#/addons">← All add-ons</a>
    <addOn.Page data={data} generation={generation} onSessionEnded={ended}/>
  </>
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
