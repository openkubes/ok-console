import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleAuthClient } from './auth/authClient'
import type { PrototypeSession } from './auth/AuthEntry'

// Console v1.2.6 F07: App Catalog is its own primary navigation entry directly under Clusters. It is listed only when the
// add-on is enabled for this installation and the session may read the catalog; the route #/addons/app-catalog, the
// Add-ons card and its Preview label stay. Platform data comes from fixtures; the session and the enablement vary.
vi.mock('./data/consoleData', async (importOriginal) => {
  const original = await importOriginal<typeof import('./data/consoleData')>()
  return { ...original, consoleDataMode: 'fixture', consoleData: original.createConsoleData('fixture') }
})

const ordinary: PrototypeSession = { method: 'local', identity: 'Operator', source: 'local account', assurance: 'Password + TOTP', expiresIn: 'Until 10:00',
  permissions: ['platform.read', 'clusters.read', 'evidence.read'] }
// Permissions as the server published them (consoleSessionProjection): the catalog API requires platform.read.
const withoutCatalog: PrototypeSession = { ...ordinary, exceptionalMethod: 'Bootstrap', permissions: ['local.users.initialize', 'local.users.recover'] }
const breakGlassReader: PrototypeSession = { ...ordinary, exceptionalMethod: 'BreakGlass' }
const authWith = (session: PrototypeSession): ConsoleAuthClient => ({
  mode: 'breakglass', restoreSession: vi.fn(async () => session), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}),
})
// The server answers the Console-wide Show Virtual Machines setting; the catalog itself is not needed for navigation.
const serve = (showVirtualMachines: boolean) => vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/console/v0/settings/platform'
  ? Response.json({ data: { showVirtualMachines, revision: null, updatedAt: null, updatedBy: null, canManage: false, reauthentication: null } })
  : new Response(null, { status: 404 })))

const ALL = ['resource-explorer', 'observability', 'security-posture', 'resource-map', 'app-catalog']
const renderShell = async ({ session = ordinary, enabled = ALL, vms = false }: { session?: PrototypeSession; enabled?: readonly string[]; vms?: boolean } = {}) => {
  serve(vms)
  vi.resetModules()
  // Fixture data has no server-side setting (it is read only for live data): the shown case answers it directly.
  if (vms) vi.doMock('./platformSettings', async (importOriginal) => ({ ...await importOriginal<typeof import('./platformSettings')>(),
    usePlatformSettings: () => {}, virtualMachinesVisible: () => true, useVirtualMachinesVisible: () => true }))
  else vi.doUnmock('./platformSettings')
  const [{ default: App }, { AddOnEnablementProvider }] = await Promise.all([import('./App'), import('./addons/enablement')])
  render(<AddOnEnablementProvider enabled={enabled}><App auth={authWith(session)}/></AddOnEnablementProvider>)
  await screen.findByRole('button', { name: /Sign out of OpenKubes Console/i })
  return screen.getByRole('navigation', { name: 'Primary navigation' })
}
const labels = (nav: HTMLElement) => within(nav).getAllByRole('link').map(link => link.querySelector('strong')?.textContent?.trim() ?? '')
const current = (nav: HTMLElement) => within(nav).getAllByRole('link').filter(link => link.hasAttribute('aria-current'))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = '#/overview' })

describe('F07 App Catalog in the primary navigation', () => {
  it('sits directly under Clusters while Virtual Machines are hidden', async () => {
    const nav = await renderShell()
    const order = labels(nav)
    expect(order.slice(order.indexOf('Clusters'), order.indexOf('Clusters') + 3)).toEqual(['Clusters', 'App Catalog', 'Resource Explorer'])
    const link = within(nav).getByRole('link', { name: /App Catalog/ })
    expect(link).toHaveAttribute('href', '#/addons/app-catalog')
    expect(link).toHaveTextContent('Preview · apps from Git')
  })

  it('stays directly under Clusters, before Virtual Machines, when they are shown', async () => {
    const nav = await renderShell({ vms: true })
    await within(nav).findByRole('link', { name: /Virtual Machines/ })
    const order = labels(nav)
    expect(order.slice(order.indexOf('Clusters'), order.indexOf('Clusters') + 4)).toEqual(['Clusters', 'App Catalog', 'Virtual Machines', 'Resource Explorer'])
  })

  it('opened by its direct address it is the one active entry; Add-ons keeps its card with the Preview label', async () => {
    window.location.hash = '#/addons/app-catalog'
    const nav = await renderShell()
    await waitFor(() => expect(current(nav)).toHaveLength(1))
    expect(current(nav)[0]).toHaveAccessibleName(/App Catalog/)
    expect(current(nav)[0]).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: /Add-ons/ })).not.toHaveAttribute('aria-current')
    fireEvent.click(within(nav).getByRole('link', { name: /Add-ons/ }))
    const card = await screen.findByRole('article', { name: 'App Catalog' })
    expect(within(card).getByText('Preview')).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: 'Open App Catalog' })).toHaveAttribute('href', '#/addons/app-catalog')
    await waitFor(() => expect(current(nav).map(link => link.textContent)).toEqual([expect.stringContaining('Add-ons')]))
  })

  it('is absent while the add-on is disabled; the direct address explains it within Add-ons', async () => {
    window.location.hash = '#/addons/app-catalog'
    const nav = await renderShell({ enabled: ALL.filter(id => id !== 'app-catalog') })
    expect(within(nav).queryByRole('link', { name: /App Catalog/ })).toBeNull()
    expect(await screen.findByText('This add-on is disabled for this installation.')).toBeInTheDocument()
    expect(current(nav)).toHaveLength(1)
    expect(current(nav)[0]).toHaveAccessibleName(/Add-ons/)
  })

  it('is offered to any session that may read the catalog, a Break-glass reader included', async () => {
    const nav = await renderShell({ session: breakGlassReader })
    expect(within(nav).getByRole('link', { name: /App Catalog/ })).toHaveAttribute('href', '#/addons/app-catalog')
  })

  it('is not offered to a session without platform.read, whose direct link stays a location within Add-ons', async () => {
    window.location.hash = '#/addons/app-catalog'
    const nav = await renderShell({ session: withoutCatalog })
    expect(within(nav).queryByRole('link', { name: /App Catalog/ })).toBeNull()
    expect(within(nav).getByRole('link', { name: /Resource Explorer/ })).toBeInTheDocument()
    await waitFor(() => expect(current(nav)).toHaveLength(1))
    expect(current(nav)[0]).toHaveAccessibleName(/Add-ons/)
    expect(current(nav)[0]).toHaveAttribute('aria-current', 'location')
  })

  it('keeps the entry, reachable by name, in the collapsed navigation', async () => {
    const nav = await renderShell()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse navigation' }))
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toHaveAttribute('aria-expanded', 'false')
    expect(within(nav).getByRole('link', { name: /App Catalog/ })).toHaveAttribute('href', '#/addons/app-catalog')
  })
})
