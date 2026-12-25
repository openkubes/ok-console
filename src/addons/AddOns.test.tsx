import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { platformFixture } from '../data/fixtures'
import { AddOns, AddOnsNavLink } from './AddOns'
import { ADD_ON_ID, ADD_ON_MATURITIES, ADD_ON_PERMISSIONS, type AddOn, type AddOnPageProps } from './contract'
import { addOns } from './registry'
import { addOnRoute } from './routes'
import { AddOnEnablementProvider } from './enablement'
import { INSTALLED_ADD_ONS } from '../../bff/addOns.mjs'

const navigate = (hash: string) => act(() => {
  window.location.hash = hash
  window.dispatchEvent(new Event('hashchange'))
})

const sample = (id: string, name: string): AddOn => ({
  id, name, description: `${name} description`, requiredPermission: 'clusters.read',
  Page: ({ onSessionEnded }: AddOnPageProps) => <section><h1>{name} page</h1><button onClick={onSessionEnded}>Simulate 401</button></section>,
})

const data = platformFixture
const session = { identity: 'Session A' }

afterEach(() => { cleanup(); window.location.hash = '' })

describe('add-on registry', () => {
  it('registers only well-formed, unique, read-only add-ons', () => {
    expect(addOns.length).toBeGreaterThan(0)
    expect(new Set(addOns.map((addOn) => addOn.id)).size).toBe(addOns.length)
    for (const addOn of addOns) {
      expect(addOn.id).toMatch(ADD_ON_ID)
      expect(ADD_ON_PERMISSIONS).toContain(addOn.requiredPermission)
      expect(addOn.name.trim()).not.toBe('')
      expect(addOn.description.trim()).not.toBe('')
      if (addOn.maturity) expect(ADD_ON_MATURITIES).toContain(addOn.maturity)
      expect((addOn.capabilities ?? []).length).toBeLessThanOrEqual(4)
    }
  })

  it('accepts only lowercase kebab-case ids', () => {
    for (const id of ['resource-explorer', 'pods', 'vm2']) expect(id).toMatch(ADD_ON_ID)
    for (const id of ['', 'Pods', '-pods', 'pods-', 'a--b', '../x', 'a/b', '2pods']) expect(id).not.toMatch(ADD_ON_ID)
  })
})

describe('add-on routing', () => {
  it('matches the catalog and one add-on exactly and rejects anything else below #/addons', () => {
    expect(addOnRoute('#/addons')).toEqual({ kind: 'catalog' })
    expect(addOnRoute('#/addons/pods')).toEqual({ kind: 'add-on', id: 'pods' })
    for (const hash of ['#/addons/', '#/addons/pods/', '#/addons/pods/extra', '#/addons/pods/extra/more', '#/addons/Pods', '#/addons/..'])
      expect(addOnRoute(hash), hash).toEqual({ kind: 'invalid' })
    expect(addOnRoute('#/workloads/pods')).toEqual({ kind: 'catalog' })
    // An add-on's own view state may follow its id as a query; the id still matches exactly.
    expect(addOnRoute('#/addons/pods?cluster=a&namespace=b')).toEqual({ kind: 'add-on', id: 'pods' })
    expect(addOnRoute('#/addons?x=1')).toEqual({ kind: 'catalog' })
    expect(addOnRoute('#/addons/pods/extra?x=1')).toEqual({ kind: 'invalid' })
  })
})

describe('Add-ons catalog', () => {
  it('presents maturity and capability tags from the contract on the card', () => {
    navigate('#/addons')
    render(<AddOns data={data} generation={1} session={session} onSessionEnded={vi.fn()} addOns={[{ ...sample('first', 'First'), maturity: 'Preview', capabilities: ['Pods', 'Read-only'] }]}/>)
    const card = screen.getByRole('article', { name: 'First' })
    expect(card).toHaveTextContent('Preview')
    expect(within(card).getByRole('list', { name: 'First shows' })).toHaveTextContent('PodsRead-only')
  })

  it('shows an empty catalog when the release includes no add-ons', () => {
    navigate('#/addons')
    render(<AddOns data={data} generation={1} session={session} onSessionEnded={vi.fn()} addOns={[]}/>)
    expect(screen.getByRole('heading', { level: 1, name: 'Add-ons' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No add-ons available' })).toBeInTheDocument()
  })

  it('lists registered add-ons and opens one from the catalog', () => {
    navigate('#/addons')
    render(<AddOns data={data} generation={1} session={session} onSessionEnded={vi.fn()} addOns={[sample('first', 'First'), sample('second', 'Second')]}/>)
    const catalog = screen.getByRole('region', { name: 'Available add-ons' })
    expect(Array.from(catalog.querySelectorAll('h2'), (heading) => heading.textContent)).toEqual(['First', 'Second'])
    expect(screen.getByRole('link', { name: 'Open Second' })).toHaveAttribute('href', '#/addons/second')

    navigate('#/addons/second')
    expect(screen.getByRole('heading', { name: 'Second page' })).toBeInTheDocument()
    // Every add-on page offers the same way back to the catalog.
    expect(screen.getByRole('link', { name: '← All add-ons' })).toHaveAttribute('href', '#/addons')
    expect(screen.queryByRole('region', { name: 'Available add-ons' })).not.toBeInTheDocument()

    navigate('#/addons')
    expect(screen.getByRole('region', { name: 'Available add-ons' })).toBeInTheDocument()
  })

  it.each(['#/addons/missing', '#/addons/first/extra', '#/addons/first/', '#/addons/'])('falls back to the catalog for %s', (hash) => {
    navigate(hash)
    render(<AddOns data={data} generation={1} session={session} onSessionEnded={vi.fn()} addOns={[sample('first', 'First')]}/>)
    expect(screen.queryByRole('heading', { name: 'First page' })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('This add-on is not part of this Console release.')
    expect(screen.getByRole('link', { name: 'Open First' })).toBeInTheDocument()
  })

  it('marks the catalog as the current page and an open add-on as a location within Add-ons', () => {
    const registered = [sample('first', 'First')]
    navigate('#/addons')
    render(<AddOnsNavLink active icon={null} addOns={registered}/>)
    const link = screen.getByRole('link', { name: /Add-ons/ })
    expect(link).toHaveAttribute('aria-current', 'page')
    navigate('#/addons/first')
    expect(link).toHaveAttribute('aria-current', 'location')
    for (const hash of ['#/addons/missing', '#/addons/first/extra']) {
      navigate(hash)
      expect(link).toHaveAttribute('aria-current', 'page')
    }
    cleanup()
    render(<AddOnsNavLink active={false} icon={null} addOns={registered}/>)
    expect(screen.getByRole('link', { name: /Add-ons/ })).not.toHaveAttribute('aria-current')
  })
})

describe('add-on session binding', () => {
  it('passes the current session end to the add-on page', () => {
    const onSessionEnded = vi.fn()
    navigate('#/addons/first')
    render(<AddOns data={data} generation={1} session={session} onSessionEnded={onSessionEnded} addOns={[sample('first', 'First')]}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Simulate 401' }))
    expect(onSessionEnded).toHaveBeenCalledOnce()
  })

  it('remounts the page for a replaced session and ignores a late session end from the earlier one', () => {
    const ends: Array<() => void> = []
    const probe: AddOn = {
      id: 'probe', name: 'Probe', description: 'Probe', requiredPermission: 'clusters.read',
      Page: ({ onSessionEnded }: AddOnPageProps) => {
        if (!ends.includes(onSessionEnded)) ends.push(onSessionEnded)
        return <p>Probe page</p>
      },
    }
    const onSessionEnded = vi.fn()
    navigate('#/addons/probe')
    const view = render(<AddOns data={data} generation={1} session={session} onSessionEnded={onSessionEnded} addOns={[probe]}/>)
    view.rerender(<AddOns data={data} generation={1} session={session} onSessionEnded={onSessionEnded} addOns={[probe]}/>)
    expect(ends).toHaveLength(1)
    view.rerender(<AddOns data={data} generation={1} session={{ identity: 'Session B' }} onSessionEnded={onSessionEnded} addOns={[probe]}/>)
    expect(ends).toHaveLength(2)
    act(() => ends[0]())
    expect(onSessionEnded).not.toHaveBeenCalled()
    act(() => ends[1]())
    expect(onSessionEnded).toHaveBeenCalledOnce()
    // Once the host is gone (the Console signed out), no page may end a later session.
    view.unmount()
    act(() => ends[1]())
    expect(onSessionEnded).toHaveBeenCalledOnce()
  })
})

describe('installation enablement (Add-on Lifecycle, Increment A)', () => {
  const host = (enabled: readonly string[] | null) => render(<AddOnEnablementProvider enabled={enabled}>
    <AddOns data={data} generation={1} session={session} onSessionEnded={() => {}}/></AddOnEnablementProvider>)

  it('the BFF knows exactly the add-ons of this release', () => {
    expect(addOns.map((addOn) => addOn.id)).toEqual([...INSTALLED_ADD_ONS])
  })

  it('lists only enabled add-ons and says the installation decides', () => {
    host([addOns[1].id])
    const grid = screen.getByRole('region', { name: 'Available add-ons' })
    expect(within(grid).getAllByRole('article').map((card) => within(card).getByRole('heading').textContent)).toEqual([addOns[1].name])
    expect(screen.getByText(/disabled for this installation\. The installation's configuration \(Helm or GitOps\) decides/)).toBeInTheDocument()
  })

  it('a disabled add-on route shows no page, only that it is disabled', () => {
    navigate(`#/addons/${addOns[0].id}`)
    host([addOns[1].id])
    expect(screen.getByRole('status')).toHaveTextContent('This add-on is disabled for this installation.')
    expect(screen.queryByRole('link', { name: '← All add-ons' })).toBeNull()
  })

  it('none enabled: an empty catalog; not published: every installed add-on', () => {
    host([])
    expect(screen.getByText('No add-ons are enabled for this installation.')).toBeInTheDocument()
    cleanup()
    host(null)
    expect(within(screen.getByRole('region', { name: 'Available add-ons' })).getAllByRole('article')).toHaveLength(addOns.length)
  })
})
