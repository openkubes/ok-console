import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AddOns, AddOnsNavLink } from './AddOns'
import { ADD_ON_ID, ADD_ON_PERMISSIONS, type AddOn, type AddOnPageProps } from './contract'
import { addOns } from './registry'
import { selectedAddOnId } from './routes'

const navigate = (hash: string) => act(() => {
  window.location.hash = hash
  window.dispatchEvent(new Event('hashchange'))
})

const sample = (id: string, name: string): AddOn => ({
  id, name, description: `${name} description`, requiredPermission: 'clusters.read',
  Page: ({ onSessionEnded }: AddOnPageProps) => <section><h1>{name} page</h1><button onClick={onSessionEnded}>Simulate 401</button></section>,
})

afterEach(() => { cleanup(); window.location.hash = '' })

describe('add-on registry', () => {
  it('registers only well-formed, unique, read-only add-ons', () => {
    expect(new Set(addOns.map((addOn) => addOn.id)).size).toBe(addOns.length)
    for (const addOn of addOns) {
      expect(addOn.id).toMatch(ADD_ON_ID)
      expect(ADD_ON_PERMISSIONS).toContain(addOn.requiredPermission)
      expect(addOn.name.trim()).not.toBe('')
      expect(addOn.description.trim()).not.toBe('')
    }
  })

  it('accepts only lowercase kebab-case ids', () => {
    for (const id of ['resource-explorer', 'pods', 'vm2']) expect(id).toMatch(ADD_ON_ID)
    for (const id of ['', 'Pods', '-pods', 'pods-', 'a--b', '../x', 'a/b', '2pods']) expect(id).not.toMatch(ADD_ON_ID)
  })
})

describe('add-on routing', () => {
  it('selects an add-on only from #/addons/<id>', () => {
    expect(selectedAddOnId('#/addons')).toBeUndefined()
    expect(selectedAddOnId('#/addons/')).toBeUndefined()
    expect(selectedAddOnId('#/addons/pods')).toBe('pods')
    expect(selectedAddOnId('#/workloads/pods')).toBeUndefined()
  })
})

describe('Add-ons catalog', () => {
  it('shows an empty catalog when the release includes no add-ons', () => {
    navigate('#/addons')
    render(<AddOns onSessionEnded={vi.fn()} addOns={[]}/>)
    expect(screen.getByRole('heading', { level: 1, name: 'Add-ons' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No add-ons available' })).toBeInTheDocument()
  })

  it('lists registered add-ons and opens one from the catalog', () => {
    navigate('#/addons')
    render(<AddOns onSessionEnded={vi.fn()} addOns={[sample('first', 'First'), sample('second', 'Second')]}/>)
    const catalog = screen.getByRole('region', { name: 'Available add-ons' })
    expect(Array.from(catalog.querySelectorAll('h2'), (heading) => heading.textContent)).toEqual(['First', 'Second'])
    expect(screen.getByRole('link', { name: 'Open Second' })).toHaveAttribute('href', '#/addons/second')

    navigate('#/addons/second')
    expect(screen.getByRole('heading', { name: 'Second page' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Available add-ons' })).not.toBeInTheDocument()

    navigate('#/addons')
    expect(screen.getByRole('region', { name: 'Available add-ons' })).toBeInTheDocument()
  })

  it('falls back to the catalog for an add-on that is not registered', () => {
    navigate('#/addons/missing')
    render(<AddOns onSessionEnded={vi.fn()} addOns={[sample('first', 'First')]}/>)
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
    navigate('#/addons/missing')
    expect(link).toHaveAttribute('aria-current', 'page')
    cleanup()
    render(<AddOnsNavLink active={false} icon={null} addOns={registered}/>)
    expect(screen.getByRole('link', { name: /Add-ons/ })).not.toHaveAttribute('aria-current')
  })

  it('passes the Console session end to the add-on page', () => {
    const onSessionEnded = vi.fn()
    navigate('#/addons/first')
    render(<AddOns onSessionEnded={onSessionEnded} addOns={[sample('first', 'First')]}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Simulate 401' }))
    expect(onSessionEnded).toHaveBeenCalledOnce()
  })
})
