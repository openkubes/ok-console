import { Suspense, useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import type { PlatformSnapshot } from '../domain/contracts'
import type { AddOn } from './contract'
import { addOns as registeredAddOns } from './registry'
import { useEnabledAddOnIds } from './enablement'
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
  // Installed in this release but not enabled for this installation (Add-on Lifecycle, Increment A).
  const disabled = route.kind === 'add-on' && !addOn && registeredAddOns.some((item) => item.id === route.id)
  return { addOn, disabled, unknown: route.kind === 'invalid' || (route.kind === 'add-on' && !addOn && !disabled) }
}
// Installed (the registry) and enabled for this installation (published by the BFF; all when not published).
const useEnabledAddOns = (addOns?: readonly AddOn[]) => {
  const enabled = useEnabledAddOnIds()
  return addOns ?? (enabled ? registeredAddOns.filter((item) => enabled.includes(item.id)) : registeredAddOns)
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

function AddOnsCatalog({ addOns, unknown, disabled }: { addOns: readonly AddOn[]; unknown: boolean; disabled: boolean }) {
  const off = registeredAddOns.length - addOns.length
  return <>
    <PageHeader eyebrow="Extensions" title="Add-ons" description="Add-ons are built into this Console release by OpenKubes. They show only data you have access to."/>
    {unknown && <p role="status">This add-on is not part of this Console release.</p>}
    {disabled && <p role="status">This add-on is disabled for this installation.</p>}
    {off > 0 && <p className="capability-preview-note">{off === 1 ? 'One add-on of this release is' : `${off} add-ons of this release are`} disabled for this installation. The installation's configuration (Helm or GitOps) decides which add-ons are enabled.</p>}
    {addOns.length === 0
      ? <StateMessage kind="empty" title="No add-ons available">{registeredAddOns.length ? 'No add-ons are enabled for this installation.' : 'This Console release includes no add-ons.'}</StateMessage>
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

// Built-in add-ons promoted to the primary navigation (Console 0.1.1), in this order. Only enabled add-ons are listed;
// the catalog under Extensions keeps listing every add-on of the release, including future ones.
// Console v1.2.6 F07: App Catalog has its own entry directly under Clusters (the host places it there with `only`).
const PRIMARY_ADD_ONS: ReadonlyArray<{ id: string, caption: string }> = [
  { id: 'app-catalog', caption: 'Preview · apps from Git' },
  { id: 'resource-explorer', caption: 'Workloads & resources' },
  { id: 'resource-map', caption: 'Declared relationships' },
  { id: 'observability', caption: 'Health & events' },
  { id: 'security-posture', caption: 'Observed indicators' },
]
const primary = (id?: string) => PRIMARY_ADD_ONS.some(item => item.id === id)
// Add-ons that this session does not see in the primary navigation (`withheld`) open as a location within Add-ons.
const promoted = (id: string | undefined, withheld: readonly string[]) => primary(id) && !withheld.includes(id!)

function AddOnPage({ addOn, data, generation, session, currentSession, onSessionEnded }: {
  addOn: AddOn; data: PlatformSnapshot; generation: number; session: object; currentSession: RefObject<object | undefined>; onSessionEnded: () => void
}) {
  // A late authentication failure from an earlier session must never end the current one.
  const ended = useCallback(() => { if (currentSession.current === session) onSessionEnded() }, [currentSession, session, onSessionEnded])
  return <>
    {!primary(addOn.id) && <a className="back-button addon-back" href="#/addons">← All add-ons</a>}
    <addOn.Page data={data} generation={generation} onSessionEnded={ended}/>
  </>
}

export function AddOns({ data, generation, session, onSessionEnded, addOns: given }: {
  data: PlatformSnapshot; generation: number; session: object; onSessionEnded: () => void; addOns?: readonly AddOn[]
}) {
  const addOns = useEnabledAddOns(given)
  const { addOn, unknown, disabled } = useSelectedAddOn(addOns)
  // The session this host currently serves; none once the host is gone.
  const currentSession = useRef<object | undefined>(session)
  useEffect(() => {
    currentSession.current = session
    return () => { currentSession.current = undefined }
  }, [session])
  if (!addOn) return <AddOnsCatalog addOns={addOns} unknown={unknown} disabled={disabled}/>
  return <Suspense fallback={<p role="status">Loading {addOn.name}…</p>}>
    <AddOnPage key={`${addOn.id}:${sessionKey(session)}`} addOn={addOn} data={data} generation={generation} session={session}
      currentSession={currentSession} onSessionEnded={onSessionEnded}/>
  </Suspense>
}

// The permanent catalog entry under Extensions. The catalog is the current page; an open add-on that is not in the
// primary navigation is a location within Add-ons.
export function AddOnsNavLink({ active, icon, addOns: given, withheld = [] }: { active: boolean; icon: ReactNode; addOns?: readonly AddOn[]; withheld?: readonly string[] }) {
  const { addOn } = useSelectedAddOn(useEnabledAddOns(given))
  const current = active && !promoted(addOn?.id, withheld)
  return <a href="#/addons" aria-current={current ? addOn ? 'location' : 'page' : undefined} className={current ? 'active' : ''}>{icon}<span><strong>Add-ons</strong><small>Built-in extensions</small></span></a>
}

// The primary navigation entries of the promoted add-ons that are enabled for this installation.
// `only` / `except` let the host place entries (F07: App Catalog after Clusters); `withheld` ones are not listed.
export function AddOnPrimaryLinks({ icon, addOns: given, only, except = [], withheld = [] }: {
  icon: (id: string) => ReactNode; addOns?: readonly AddOn[]; only?: readonly string[]; except?: readonly string[]; withheld?: readonly string[]
}) {
  const addOns = useEnabledAddOns(given)
  const { addOn: open } = useSelectedAddOn(addOns)
  return <>{PRIMARY_ADD_ONS.map(({ id, caption }) => {
    const addOn = addOns.find(item => item.id === id)
    if (!addOn || (only && !only.includes(id)) || except.includes(id) || withheld.includes(id)) return null
    const active = open?.id === id
    return <a key={id} href={addOnHref(id)} aria-current={active ? 'page' : undefined} className={active ? 'active' : ''}>{icon(id)}<span><strong>{addOn.name}</strong><small>{caption}</small></span></a>
  })}</>
}

// The page title of the add-on route: the open add-on's name, or Add-ons for the catalog.
// eslint-disable-next-line react-refresh/only-export-components
export function useAddOnTitle(given?: readonly AddOn[]) {
  const { addOn } = useSelectedAddOn(useEnabledAddOns(given))
  return addOn?.name ?? 'Add-ons'
}
