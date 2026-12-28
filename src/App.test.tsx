import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { consoleData } from './data/consoleData'
import { BffConsoleAdapter, ConsoleDataError } from './data/bffAdapter'
import { platformFixture } from './data/fixtures'
import clusterListExample from '../contracts/presentation/v0alpha1/examples/cluster-list.json'
import evidenceExample from '../contracts/presentation/v0alpha1/examples/evidence-reference.json'
import detailExample from '../contracts/presentation/v0alpha1/examples/cluster-detail.json'
import overviewExample from '../contracts/presentation/v0alpha1/examples/platform-overview.json'
import type { PlatformOverviewData } from './domain/presentationContract'
import type { ConsoleAuthClient } from './auth/authClient'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'


const wjaxPreview = vi.hoisted(() => ({ enabled: false }))
vi.mock('./wjax/localPreview', () => ({ get wjaxLocalPreviewEnabled() { return wjaxPreview.enabled } }))

const dataMode = vi.hoisted(() => ({ value: 'fixture' as 'fixture' | 'bff' }))
// WP02: these tests sign in with the prototype flow, which has no server-side platform settings. Tests that exercise
// the setting make the real hook read it as a server session would (fetch, refresh, focus, fail closed).
const serverSession = vi.hoisted(() => ({ value: false }))
vi.mock('./platformSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./platformSettings')>()
  return { ...actual, usePlatformSettings: (active: boolean, key: unknown) => actual.usePlatformSettings(active || serverSession.value, key) }
})
vi.mock('./data/consoleData', async (importOriginal) => ({
  ...await importOriginal<typeof import('./data/consoleData')>(),
  get consoleDataMode() { return dataMode.value },
}))

const shellEntries = (log: HTMLElement) => Array.from(log.children).map((entry) => ({
  className: entry.className, text: entry.querySelector('pre')?.textContent,
}))

const entry = (kind: string, text: string) => ({ className: `terminal-entry terminal-${kind}`, text })
const proposal = entry('proposal', 'Suggested read-only command · kubectl get clusterconditions -o wide')

const renderSignedIn = async () => {
  render(<App />)
  fireEvent.click(await screen.findByRole('button', { name: /Continue with OpenKubes Identity/i }))
  fireEvent.click(screen.getByRole('button', { name: /Simulate identity provider return/i }))
  expect(await screen.findByRole('heading', { name: 'Identity verified' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /Enter Console/i }))
  await screen.findByRole('button', { name: /Sign out of OpenKubes Console/i })
}

beforeEach(() => { window.location.hash = '#/overview'; dataMode.value = 'fixture'; wjaxPreview.enabled = false; serverSession.value = false; localStorage.clear() })
// WP02 (F06): answers the Console-wide setting the way the server does; every other request goes to the original fetch.
const realFetch = globalThis.fetch
const vmSetting = (show: boolean | 'error' | (() => boolean)) => {
  serverSession.value = true
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (!String(input).endsWith('/api/console/v0/settings/platform')) return realFetch(input, init)
    if (show === 'error') return new Response('{}', { status: 503 })
    const value = typeof show === 'function' ? show() : show
    return new Response(JSON.stringify({ data: { showVirtualMachines: value, revision: null, updatedAt: null, updatedBy: null, canManage: false, reauthentication: null } }), { status: 200 })
  })
}

const openShell = async (name = 'ok-mgmt') => {
  window.location.hash = '#/clusters'
  await renderSignedIn()
  fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }))
  fireEvent.click(await screen.findByRole('button', { name: /Open Shell/i }))
  const shell = within(await screen.findByRole('dialog', { name: `Shell · ${name}` }))
  return { ...shell, run: (value: string) => {
    fireEvent.change(shell.getByPlaceholderText(/read-only command or ask why/i), { target: { value } })
    fireEvent.click(shell.getByRole('button', { name: /^Run$/ }))
  }, log: shell.getByRole('log') }
}

describe('OpenKubes Console', () => {

  it('suppresses all Platform metrics values and notes in browser fixture mode', async () => {
    await renderSignedIn()
    const metrics = await screen.findByRole('region', { name: 'Platform metrics' })
    expect(metrics).toHaveTextContent('ClustersUnavailableNot available while observations are incompleteCapabilitiesUnavailableNot available while observations are incompleteWorkload claimsUnavailableNot available while observations are incompleteOpen findingsUnavailableNot available while observations are incomplete')
    expect(within(metrics).getAllByText('Unavailable', { exact: true })).toHaveLength(4)
    expect(metrics).not.toHaveTextContent(/ready|conformant|converging|in progress|critical|management plane/i)
  })


  it('keeps protected platform content behind federated-first sign-in', async () => {
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Continue with OpenKubes Identity/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Use a local account/i })).toHaveTextContent(/Bootstrap \/ break-glass only/i)
    expect(screen.queryByText('ok-mgmt')).not.toBeInTheDocument()
  })

  it('labels public fixture previews, keeps NVKE features and hides personal identity', async () => {
    vi.stubEnv('VITE_CONSOLE_PUBLIC_DEMO', 'true')
    try {
      render(<App />)
      expect(screen.getByRole('note', { name: 'Simulated demo' })).toHaveTextContent('No live infrastructure connected')
      fireEvent.click(await screen.findByRole('button', { name: /Continue with OpenKubes Identity/i }))
      fireEvent.click(screen.getByRole('button', { name: /Simulate identity provider return/i }))
      fireEvent.click(await screen.findByRole('button', { name: /Enter Console/i }))
      expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
      expect(screen.getByRole('note', { name: 'Simulated demo' })).toHaveTextContent('No live infrastructure or AI service is connected')
      expect(screen.getByText('Demo Visitor')).toBeInTheDocument()
      expect(screen.getByText('Simulated Session')).toBeInTheDocument()
      expect(screen.getByText('Explore a simulated sovereign OpenKubes platform through contracts, clusters, and evidence.')).toBeInTheDocument()
      expect(screen.queryByText('Arash Kaffamanesh')).not.toBeInTheDocument()
    } finally { vi.unstubAllEnvs() }
  })

  it('welcomes signed-in users with the product name without public demo build', async () => {
    await renderSignedIn()
    expect(screen.queryByRole('note', { name: 'Simulated demo' })).not.toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.getByText('Arash Kaffamanesh')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Hello Arash/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/Hello Arash/)).not.toBeInTheDocument()
    expect(screen.getByText('One evidence-backed view across your sovereign OpenKubes platforms.')).toBeInTheDocument()
  })

  it('restores a live BFF session before exposing platform data and logs out server-side', async () => {
    const auth: ConsoleAuthClient = {
      mode: 'oidc',
      restoreSession: vi.fn(async () => ({ method: 'oidc' as const, identity: 'Live User', source: 'provider-1', assurance: 'Federated · MFA', expiresIn: 'Until 10:00' })),
      startOidc: vi.fn(),
      authenticateLocal: vi.fn(),
      logout: vi.fn(async () => {}),
    }
    render(<App auth={auth}/>)

    expect(screen.getByText('Checking secure Console session…')).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.getByText('Live User')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Sign out of OpenKubes Console/i }))
    await waitFor(() => expect(auth.logout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Sign out of OpenKubes Console/i })).not.toBeInTheDocument())
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Local account not enabled/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Use a local account/i })).not.toBeInTheDocument()
  })

  it.each([
    ['bootstrap', 'BreakGlass', 'Break-glass session'],
    ['breakglass', 'Bootstrap', 'Bootstrap session'],
  ] as const)('labels a restored session by its server-side method, not the %s build mode', async (mode, exceptionalMethod, label) => {
    const auth: ConsoleAuthClient = {
      mode,
      restoreSession: vi.fn(async () => ({ method: 'local' as const, exceptionalMethod, identity: 'Recovery Admin', source: `${exceptionalMethod} local account`, assurance: 'Password · ExceptionalAccess', expiresIn: 'Until 10:00' })),
      startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}),
    }
    render(<App auth={auth}/>)
    expect(await screen.findByText(label)).toBeInTheDocument()
  })

  it('hands the live sign-in action to the fixed OIDC client port', async () => {
    const auth: ConsoleAuthClient = {
      mode: 'oidc', restoreSession: vi.fn(async () => null), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}),
    }
    render(<App auth={auth}/>)
    fireEvent.click(await screen.findByRole('button', { name: /Continue with OpenKubes Identity/i }))
    fireEvent.click(screen.getByRole('button', { name: /Continue to identity provider/i }))
    expect(auth.startOidc).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Simulation only/i)).not.toBeInTheDocument()
  })

  it('reviews a federated identity separately from authority and signs out safely', async () => {
    await renderSignedIn()
    expect(screen.getByText('Federated identity')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Sign out of OpenKubes Console/i }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Sign out of OpenKubes Console/i })).not.toBeInTheDocument())
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.queryByText('ok-mgmt')).not.toBeInTheDocument()
  })

  it('guards local bootstrap access with a reason and explicit acknowledgement', async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: /Use a local account/i }))
    expect(screen.getByRole('heading', { name: 'Bootstrap / break-glass' })).toBeInTheDocument()
    const review = screen.getByRole('button', { name: /Review local session/i })
    expect(review).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Local username'), { target: { value: 'bootstrap-admin' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'prototype-only' } })
    fireEvent.change(screen.getByLabelText(/Operational reason/i), { target: { value: 'Federation is unavailable during recovery' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /time-bound and audited/i }))
    expect(review).toBeEnabled()
    fireEvent.click(review)
    expect(await screen.findByRole('heading', { name: 'Review break-glass session' })).toBeInTheDocument()
    expect(screen.getByText('Local bootstrap / break-glass')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('prototype-only')).not.toBeInTheDocument()
  })

  it('submits live break-glass credentials only through the auth client and enters with its session projection', async () => {
    const authenticateLocal = vi.fn(async () => ({
      method: 'local' as const, identity: 'Recovery Admin', source: 'BreakGlass local account',
      assurance: 'Password · ExceptionalAccess', expiresIn: 'Until 10:00',
    }))
    const auth: ConsoleAuthClient = {
      mode: 'breakglass', restoreSession: vi.fn(async () => null), startOidc: vi.fn(),
      authenticateLocal, logout: vi.fn(async () => {}),
    }
    render(<App auth={auth}/>)
    fireEvent.click(await screen.findByRole('button', { name: /Use a local account/i }))
    expect(screen.getByRole('heading', { name: 'Break-glass access' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Local username'), { target: { value: 'recovery-admin' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'one-time-secret' } })
    fireEvent.change(screen.getByLabelText(/Operational reason/i), { target: { value: 'Federation provider is unavailable' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /time-bound and audited/i }))
    fireEvent.click(screen.getByRole('button', { name: /Authenticate and enter Console/i }))

    await waitFor(() => expect(authenticateLocal).toHaveBeenCalledWith({
      username: 'recovery-admin', password: 'one-time-secret', reason: 'Federation provider is unavailable',
    }))
    expect(await screen.findByRole('heading', { name: 'Welcome to OpenKubes' })).toBeInTheDocument()
    expect(screen.getByText('Recovery Admin')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('one-time-secret')).not.toBeInTheDocument()
  })

  it('shows bootstrap as the sole live entry method and clears a rejected password', async () => {
    const auth: ConsoleAuthClient = {
      mode: 'bootstrap', restoreSession: vi.fn(async () => null), startOidc: vi.fn(),
      authenticateLocal: vi.fn(async () => { throw new Error('private dependency detail') }), logout: vi.fn(async () => {}),
    }
    render(<App auth={auth}/>)
    expect(await screen.findByRole('button', { name: /Use a local account/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue with OpenKubes Identity/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Use a local account/i }))
    fireEvent.change(screen.getByLabelText('Local username'), { target: { value: 'bootstrap-admin' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'bootstrap-secret' } })
    fireEvent.change(screen.getByLabelText(/Operational reason/i), { target: { value: 'Initial platform bootstrap' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /time-bound and audited/i }))
    fireEvent.click(screen.getByRole('button', { name: /Authenticate and enter Console/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Exceptional local access could not be completed.')
    expect(screen.queryByDisplayValue('bootstrap-secret')).not.toBeInTheDocument()
    expect(screen.queryByText('private dependency detail')).not.toBeInTheDocument()
  })

  it('renders the management plane first with evidence-backed status', async () => {
    await renderSignedIn()
    const managementMarkers = screen.getAllByText('Management plane')
    expect(managementMarkers.length).toBeGreaterThan(0)
    expect(screen.getAllByText('ok-mgmt').length).toBeGreaterThan(0)
  })

  it('labels illustrative capability fixtures separately from empty live observations in an explicit demo build', async () => {
    vi.stubEnv('VITE_CONSOLE_PREVIEW_CONTENT', 'true')
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({
      ...structuredClone(platformFixture),
      source: 'bff',
      capabilities: [],
    })
    dataMode.value = 'bff'
    window.location.hash = '#/capabilities'
    try {
      await renderSignedIn()
      expect(screen.getByText('Demo catalog')).toBeInTheDocument()
      expect(screen.getByText(/These seven entries are demo fixtures, not observations from ok-shared/i)).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Identity' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Messaging' })).toBeInTheDocument()
    } finally {
      getSnapshot.mockRestore()
      vi.unstubAllEnvs()
      dataMode.value = 'fixture'
    }
  })

  it('shows only integrated features in live mode by default, never substituting fixtures for live data', async () => {
    const snapshot = structuredClone(platformFixture)
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({
      ...snapshot,
      source: 'bff',
      capabilities: [],
      clusters: snapshot.clusters.map((cluster) => ({ ...cluster, capabilityDetails: undefined })),
    })
    dataMode.value = 'bff'
    window.location.hash = '#/capabilities'
    try {
      await renderSignedIn()
      // A page without a configured source falls back to the overview instead of a fixture catalog.
      expect(await screen.findByRole('heading', { name: /^Welcome to/ })).toBeInTheDocument()
      expect(screen.queryByText('Demo catalog')).not.toBeInTheDocument()
      const nav = screen.getByRole('navigation')
      // WP02: Virtual Machines appear only once the Console-wide setting is on; unknown (no answer) is off.
      expect(within(nav).queryByRole('link', { name: /Virtual Machines/ })).not.toBeInTheDocument()
      for (const hidden of [/Developer Workspaces/, /AI Agents/, /Capabilities/]) {
        expect(within(nav).queryByRole('link', { name: hidden })).not.toBeInTheDocument()
      }
      expect(within(nav).getByRole('link', { name: /Clusters/ })).toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: 'Search platform' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Notifications' })).not.toBeInTheDocument()
      expect(screen.queryByText('Community preview')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Ask OK AI/ })).not.toBeInTheDocument()
    } finally {
      getSnapshot.mockRestore()
      dataMode.value = 'fixture'
    }
  })

  it('presents live observations without unconfigured metrics, degradation or prototype wording', async () => {
    const data = structuredClone(platformFixture)
    Object.assign(data, { source: 'bff', freshness: 'Current', clusterListFreshness: 'Current', warnings: [], claims: [] })
    data.clusters.forEach(cluster => { cluster.freshness = 'Current'; cluster.readiness = 'Ready' })
    data.evidence.forEach(item => { item.freshness = 'Current'; item.outcome = 'Ready'; item.immutable = false })
    const total = data.clusters.length
    const unobserved = { total: null, ready: null, pending: null, failed: null, unknown: null }
    data.overview = {
      clusters: { total, ready: total, pending: 0, failed: 0, unknown: 0 }, managementPlane: null, recentPlacements: [],
      capabilities: unobserved, workloadClaims: unobserved, openFindings: { total: null, critical: null }, configuredMetrics: [],
    }
    const liveAuth: ConsoleAuthClient = {
      mode: 'oidc', restoreSession: async () => ({ method: 'oidc', identity: 'Live Viewer', source: 'test', assurance: 'Federated', expiresIn: '1h' }),
      startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(),
    }
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(data)
    dataMode.value = 'bff'
    try {
      render(<App auth={liveAuth}/>)
      await screen.findByRole('button', { name: /Sign out of/ })
      const metrics = screen.getByRole('region', { name: 'Platform metrics' })
      expect([...metrics.querySelectorAll('.metric-top > span:first-child')].map(item => item.textContent)).toEqual(['Clusters'])
      expect(metrics.querySelector('.metric > strong')).toHaveTextContent(String(total))
      expect(metrics.querySelector('.metric > small')).toHaveTextContent(`${total} ready · 0 management plane`)
      expect(document.querySelector('.data-warning')).toBeNull()
      expect(document.querySelector('.context-switcher')).toBeNull()
      expect(document.querySelector('.product-footer > span')).toHaveTextContent(/^OpenKubes Platform Console$/)
      expect(document.querySelector('.product-footer')).not.toHaveTextContent('Prototype')
      window.location.hash = '#/evidence'
      fireEvent(window, new Event('hashchange'))
      expect(await screen.findByRole('heading', { name: 'Evidence & Audit' })).toBeInTheDocument()
      expect(screen.queryByText('Roadmap preview')).not.toBeInTheDocument()
      expect(screen.queryByText(/Preview only/)).not.toBeInTheDocument()
    } finally {
      getSnapshot.mockRestore()
      dataMode.value = 'fixture'
    }
  })

  it('keeps prototype wording and roadmap preview in fixture mode', async () => {
    window.location.hash = '#/evidence'
    await renderSignedIn()
    expect(await screen.findByText('Roadmap preview')).toBeInTheDocument()
    expect(document.querySelector('.context-switcher')).toHaveTextContent('DistributionOpenKubes Platform')
    expect(document.querySelector('.product-footer > span')).toHaveTextContent(/^OpenKubes Console Prototype$/)
  })

  it('keeps a configured VM source visible when it fails, and omits prototype cluster actions in live mode', async () => {
    const snapshot = structuredClone(platformFixture)
    const hosting = snapshot.clusters[0]
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({
      ...snapshot,
      source: 'bff',
      overview: {
        clusters: { total: 1, ready: 1, pending: 0, failed: 0, unknown: 0 },
        capabilities: { total: 0, ready: 0, pending: 0, failed: 0, unknown: 0 },
        workloadClaims: { total: 0, ready: 0, pending: 0, failed: 0, unknown: 0 },
        openFindings: { total: 0, critical: 0 },
        managementPlane: null,
        recentPlacements: [],
        // A configured VM source that fails reports itself as unavailable.
        virtualMachineInventory: { schema: 'openkubes.virtual-machine-inventory/v1', clusterId: hosting.id, status: 'unavailable' },
      },
    } as unknown as typeof snapshot)
    dataMode.value = 'bff'
    // The Virtual Machines page reads every visible cluster through the per-cluster selector.
    consoleData.getVirtualMachineInventory = vi.fn(async (id: string) => id === hosting.id
      ? { schema: 'openkubes.virtual-machine-inventory/v1' as const, clusterId: hosting.id, status: 'unavailable' as const } : undefined)
    window.location.hash = '#/virtual-machines'
    const setting = vmSetting(true)
    try {
      await renderSignedIn()
      expect(await screen.findByRole('heading', { name: 'VM inventory unavailable' })).toBeInTheDocument()
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name: /Clusters/ }))
      fireEvent.click(await screen.findByRole('button', { name: `Open ${hosting.name}` }))
      expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Changes' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Open Shell/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Propose change' })).not.toBeInTheDocument()
    } finally {
      setting.mockRestore()
      getSnapshot.mockRestore()
      delete consoleData.getVirtualMachineInventory
      dataMode.value = 'fixture'
    }
  })

  it('never shows fixture numbers for live overview metrics without an overview projection', async () => {
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({
      ...structuredClone(platformFixture),
      source: 'bff',
      overview: undefined,
    })
    dataMode.value = 'bff'
    try {
      await renderSignedIn()
      const metrics = await screen.findByRole('region', { name: 'Platform metrics' })
      expect(metrics).toHaveTextContent('Not available while observations are incomplete')
      expect(metrics).not.toHaveTextContent(/5 conformant|2 in progress|critical policy violations/)
    } finally {
      getSnapshot.mockRestore()
      dataMode.value = 'fixture'
    }
  })

  it('exposes all curated product areas in navigation', async () => {
    await renderSignedIn()
    for (const label of ['Platform Overview', 'Clusters', 'Resource Explorer', 'AI Agents', 'Capabilities', 'Evidence & Audit']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0)
    }
    // WP02: fixture data has no Console-wide setting, so Virtual Machines stay hidden, prototypes included.
    expect(screen.queryByText('Virtual Machines')).not.toBeInTheDocument()
  })

  // Console 0.1.1: the built-in add-ons are first-class entries; Resource Explorer replaces the Workloads entry.
  it('lists the platform pages, the built-in add-ons and Evidence in one primary order, the catalog under Extensions', async () => {
    await renderSignedIn()
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' })
    const labels = within(nav).getAllByRole('link').map(link => link.querySelector('strong')?.textContent?.trim() ?? '')
    const order = ['Platform Overview', 'Clusters', 'Resource Explorer', 'Resource Map', 'Observability', 'Security Posture', 'Evidence & Audit', 'GitOps and Skills Planned', 'Add-ons']
    expect(labels.filter(label => order.includes(label))).toEqual(order)
    expect(within(nav).queryByRole('link', { name: /^Workloads/ })).toBeNull()
    const text = nav.textContent ?? ''
    expect(text.indexOf('Extensions')).toBeGreaterThan(text.indexOf('GitOps and Skills'))
  })

  it('keeps the Workloads page, its route and direct links without a navigation entry', async () => {
    window.location.hash = '#/workloads'
    await renderSignedIn()
    expect(await screen.findByRole('heading', { level: 1, name: 'Workloads' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Primary navigation' })).queryByRole('link', { name: /^Workloads/ })).toBeNull()
  })

  it('groups Add-ons under Extensions after the product pages (ADR-049)', async () => {
    await renderSignedIn()
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' })
    const text = nav.textContent ?? ''
    expect(text.indexOf('Extensions')).toBeGreaterThan(text.indexOf('Evidence & Audit'))
    expect(text.indexOf('Add-ons')).toBeGreaterThan(text.indexOf('Extensions'))
    expect(within(nav).queryByText('Administration')).toBeNull()
  })

  it('offers the GitOps and Skills roadmap preview, marked Planned, after Evidence & Audit in live mode (OK-270 Track A)', async () => {
    const snapshot = structuredClone(platformFixture)
    const getSnapshot = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({ ...snapshot, source: 'bff' })
    dataMode.value = 'bff'
    window.location.hash = '#/gitops-skills'
    try {
      await renderSignedIn()
      expect(await screen.findByRole('heading', { level: 1, name: 'GitOps and Skills' })).toBeInTheDocument()
      expect(screen.getByText('Target release: v1.3 (tentative)')).toBeInTheDocument()
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' })
      const link = within(nav).getByRole('link', { name: /GitOps and Skills/ })
      expect(link).toHaveAttribute('href', '#/gitops-skills')
      expect(link).toHaveAttribute('aria-current', 'page')
      expect(within(link).getByText('Planned')).toBeInTheDocument()
      const text = nav.textContent ?? ''
      expect(text.indexOf('GitOps and Skills')).toBeGreaterThan(text.indexOf('Evidence & Audit'))
      expect(text.indexOf('Extensions')).toBeGreaterThan(text.indexOf('GitOps and Skills'))
    } finally {
      getSnapshot.mockRestore()
      dataMode.value = 'fixture'
    }
  })

  it('offers no Create Cluster: provisioning belongs to OK CLI and GitOps', async () => {
    window.location.hash = '#/create'
    await renderSignedIn()
    expect(await screen.findByRole('heading', { name: /^Welcome to/ })).toBeInTheDocument()
    expect(screen.queryByText('Create Cluster')).not.toBeInTheDocument()
    expect(document.querySelector('a[href="#/create"]')).toBeNull()
    expect(document.querySelector('a[href="#/register"]')).toBeNull()
  })

  it('opens a cluster-scoped shell and blocks mutating commands', async () => {
    const shell = await openShell()
    expect(shell.log.querySelector('pre')?.textContent).toBe('Read-only prototype session established for ok-mgmt. No credential, kubeconfig, WebSocket, or backend connection was created.')

    shell.run('clear')
    shell.run('kubectl delete node observed-node')
    expect(shellEntries(shell.log)).toEqual([
      entry('command', 'kubectl delete node observed-node'),
      entry('blocked', 'BLOCKED · This read-only prototype cannot invoke a mutating operation. A production request would enter Review → Authorization → Execution.'),
    ])
    shell.run('clear')
    shell.run('why is this cluster ready?')
    expect(shellEntries(shell.log)).toEqual([
      entry('command', 'why is this cluster ready?'),
      entry('ai', 'This shell session holds readiness Unknown for ok-mgmt.\nDeclared: Unknown — Historical fixture · Contract accepted · generation 14\nInfrastructure: Unknown — Historical fixture · 3 control-plane nodes healthy\nControl plane: Unknown — Historical fixture · API and controllers observed\nCapabilities: Unknown — Historical fixture · 4 of 4 required contracts conformant'),
      proposal,
    ])
  })

  it.each(['ok-mgmt', 'edge-07'])('asserts complete diagnostic responses for %s', async (name) => {
    const shell = await openShell(name)
    for (const [command, kind, text] of [
      ['kubectl get nodes', 'blocked', 'UNAVAILABLE · Node listings are not available from the observed-state contract.'],
      ['kubectl get namespaces', 'blocked', 'UNAVAILABLE · Namespace listings are not available from the observed-state contract.'],
      ['help', 'output', 'Allowed examples:\n  kubectl get clusterconditions -o wide\n  ok evidence explain\n  why is this cluster pending?'],
      ['whoami', 'blocked', 'UNKNOWN · This command is not in the prototype read-only allowlist. Type “help” to see supported diagnostics.'],
    ]) {
      shell.run('clear')
      shell.run(command)
      expect(shellEntries(shell.log)).toEqual([entry('command', command), entry(kind, text)])
    }
    expect(within(shell.getByRole('combobox', { name: 'Shell namespace' })).getAllByRole('option').map((option) => option.textContent)).toEqual(['all namespaces'])
    expect(shell.queryByRole('button', { name: 'kubectl get nodes' })).not.toBeInTheDocument()
    expect(shell.queryByRole('button', { name: 'kubectl get namespaces' })).not.toBeInTheDocument()
  })

  it.each(['ok evidence explain', 'why is this cluster pending?'])(
    'reports Unknown and unavailable conditions for a BFF-adapted summary in fixture mode: %s', async (command) => {
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        const body = url.endsWith('/overview') ? overviewExample
          : url.endsWith('/clusters') ? clusterListExample : evidenceExample
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch
      const adapter = new BffConsoleAdapter('/api/console/v0', fetcher)
      const snapshot = await adapter.getSnapshot()
      const cluster = snapshot.clusters.find((item) => item.name === 'edge-07')!
      expect(cluster.readiness).toBe('Unknown')
      expect(cluster.lifecycle).toEqual([])
      const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot)
      try {
        const shell = await openShell('edge-07')
        shell.run('clear')
        shell.run(command)
        expect(shellEntries(shell.log)).toEqual([
          entry('command', command),
          entry('ai', 'This shell session holds readiness Unknown for edge-07. This shell session holds no lifecycle detail for edge-07.'),
          proposal,
        ])
        shell.run('clear')
        fireEvent.click(shell.getByRole('button', { name: 'kubectl get clusterconditions -o wide' }))
        expect(shellEntries(shell.log)).toEqual([
          entry('command', 'kubectl get clusterconditions -o wide'),
          entry('blocked', 'UNAVAILABLE · This shell session holds no lifecycle detail for edge-07.'),
        ])
        shell.run('clear')
        shell.run('evidence')
        expect(shellEntries(shell.log)).toEqual([
          entry('command', 'evidence'),
          entry('output', 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-edge-unknown\nCONTRACT     platform.openkubes.io/v1alpha0\nREVISION     rev-88e913\nREADINESS    Unknown\nSOURCE       bff'),
        ])
      } finally {
        observation.mockRestore()
      }
    },
  )

  // Expected output is literal and independent of the mutable cluster snapshot.
  it.each([
    {
      name: 'unknown without stages', readiness: 'Unknown', states: [], source: 'fixture',
      explanation: 'This shell session holds readiness Unknown for ok-mgmt. This shell session holds no lifecycle detail for ok-mgmt.',
      conditions: 'UNAVAILABLE · This shell session holds no lifecycle detail for ok-mgmt.',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Unknown\nSOURCE       fixture',
    },
    {
      name: 'ready without stages', readiness: 'Ready', states: [], source: undefined,
      explanation: 'This shell session holds readiness Ready for ok-mgmt. This shell session holds no lifecycle detail for ok-mgmt.',
      conditions: 'UNAVAILABLE · This shell session holds no lifecycle detail for ok-mgmt.',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Ready\nSOURCE       unspecified',
    },
    {
      name: 'unknown with ready stages', readiness: 'Unknown', states: ['Ready', 'Ready'], source: 'bff',
      explanation: 'This shell session holds readiness Unknown for ok-mgmt. Its 2 lifecycle stage(s) all report Ready; stages do not establish overall readiness.',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1\nStage 2            Ready    Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Unknown\nSOURCE       bff',
    },
    {
      name: 'pending with ready stages', readiness: 'Pending', states: ['Ready', 'Ready'], source: 'fixture',
      explanation: 'This shell session holds readiness Pending for ok-mgmt. Its 2 lifecycle stage(s) all report Ready; stages do not establish overall readiness.',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1\nStage 2            Ready    Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Pending\nSOURCE       fixture',
    },
    {
      name: 'ready with two ready stages', readiness: 'Ready', states: ['Ready', 'Ready'], source: 'fixture',
      explanation: 'This shell session holds readiness Ready and 2 lifecycle stage(s), all reporting Ready.',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1\nStage 2            Ready    Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Ready\nSOURCE       fixture',
    },
    {
      name: 'ready with pending stage', readiness: 'Ready', states: ['Ready', 'Pending'], source: 'bff',
      explanation: 'This shell session holds readiness Ready for ok-mgmt.\nStage 2: Pending — Detail 2',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1\nStage 2            Pending  Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Ready\nSOURCE       bff',
    },
    {
      name: 'ready with failed stage', readiness: 'Ready', states: ['Failed'], source: 'fixture',
      explanation: 'This shell session holds readiness Ready for ok-mgmt.\nStage 1: Failed — Detail 1',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Failed   Detail 1',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Ready\nSOURCE       fixture',
    },
    {
      name: 'unknown with failed stage', readiness: 'Unknown', states: ['Failed'], source: undefined,
      explanation: 'This shell session holds readiness Unknown for ok-mgmt.\nStage 1: Failed — Detail 1',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Failed   Detail 1',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Unknown\nSOURCE       unspecified',
    },
    {
      name: 'failed with mixed stages', readiness: 'Failed', states: ['Pending', 'Failed'], source: 'fixture',
      explanation: 'This shell session holds readiness Failed for ok-mgmt.\nStage 1: Pending — Detail 1\nStage 2: Failed — Detail 2',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Pending  Detail 1\nStage 2            Failed   Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Failed\nSOURCE       fixture',
    },
    {
      name: 'unknown with unknown stage', readiness: 'Unknown', states: ['Unknown'], source: 'bff',
      explanation: 'This shell session holds readiness Unknown for ok-mgmt.\nStage 1: Unknown — Detail 1',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Unknown  Detail 1',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Unknown\nSOURCE       bff',
    },
    {
      name: 'ready with one ready stage', readiness: 'Ready', states: ['Ready'], source: 'fixture',
      explanation: 'This shell session holds readiness Ready and 1 lifecycle stage(s), all reporting Ready.',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Ready\nSOURCE       fixture',
    },
    {
      name: 'failed with three non-ready stages', readiness: 'Failed', states: ['Pending', 'Unknown', 'Failed'], source: 'bff',
      explanation: 'This shell session holds readiness Failed for ok-mgmt.\nStage 1: Pending — Detail 1\nStage 2: Unknown — Detail 2\nStage 3: Failed — Detail 3',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Pending  Detail 1\nStage 2            Unknown  Detail 2\nStage 3            Failed   Detail 3',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Failed\nSOURCE       bff',
    },
    {
      name: 'failed without stages', readiness: 'Failed', states: [], source: 'fixture',
      explanation: 'This shell session holds readiness Failed for ok-mgmt. This shell session holds no lifecycle detail for ok-mgmt.',
      conditions: 'UNAVAILABLE · This shell session holds no lifecycle detail for ok-mgmt.',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Failed\nSOURCE       fixture',
    },
    {
      name: 'failed with ready stages', readiness: 'Failed', states: ['Ready', 'Ready'], source: 'fixture',
      explanation: 'This shell session holds readiness Failed for ok-mgmt. Its 2 lifecycle stage(s) all report Ready; stages do not establish overall readiness.',
      conditions: 'This shell session holds the following lifecycle snapshot:\nStage 1            Ready    Detail 1\nStage 2            Ready    Detail 2',
      evidence: 'This shell session holds the following evidence snapshot:\nEVIDENCE     ev-mgmt-ready\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     rev-7d2a9c\nREADINESS    Failed\nSOURCE       fixture',
    },
  ] as const)('keeps readiness independent of stages: $name', async ({ readiness, states, source, explanation, conditions, evidence }) => {
    const snapshot = await consoleData.getSnapshot()
    snapshot.source = source
    const cluster = snapshot.clusters.find((item) => item.name === 'ok-mgmt')!
    cluster.readiness = readiness
    cluster.lifecycle = states.map((state, index) => ({ label: `Stage ${index + 1}`, state, detail: `Detail ${index + 1}` }))
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot)
    try {
      const shell = await openShell()
      shell.run('clear')
      shell.run('ok evidence explain')
      expect(shellEntries(shell.log)).toEqual([
        entry('command', 'ok evidence explain'), entry('ai', explanation), proposal,
      ])
      shell.run('clear')
      shell.run('kubectl get clusterconditions -o wide')
      expect(shellEntries(shell.log)).toEqual([
        entry('command', 'kubectl get clusterconditions -o wide'),
        entry(states.length ? 'output' : 'blocked', conditions),
      ])
      shell.run('clear')
      shell.run('evidence')
      expect(shellEntries(shell.log)).toEqual([entry('command', 'evidence'), entry('output', evidence)])
    } finally {
      observation.mockRestore()
    }
  })

  it.each(['resolved', 'rejected'] as const)('uses the latest effective cluster for new shell commands when BFF detail is %s', async (status) => {
    dataMode.value = 'bff'
    vi.stubEnv('VITE_CONSOLE_PREVIEW_CONTENT', 'true')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const referencesLoaded = new Set<string>()
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/clusters/')) {
        // Initial fleet loading resolves capability references before the separate
        // selected-detail request whose completion this test controls.
        if (!referencesLoaded.has(url)) {
          referencesLoaded.add(url)
          const summary = clusterListExample.data.items.find(item => url.endsWith(`/${item.id}`))!
          return new Response(JSON.stringify({ ...detailExample, data: { ...detailExample.data, ...summary, capabilities: [], lifecycle: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        await gate
        if (status === 'rejected') throw new Error('Detail unavailable')
        return new Response(JSON.stringify({ ...detailExample, data: { ...detailExample.data, id: 'cluster-ok-mgmt', name: 'ok-mgmt', role: 'Management plane', readiness: 'Failed', revision: 'rev-new' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      const body = url.endsWith('/overview') ? overviewExample
        : url.endsWith('/clusters') ? clusterListExample : evidenceExample
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    const adapter = new BffConsoleAdapter('/api/console/v0', fetcher)
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockImplementation(() => adapter.getSnapshot())
    const detail = vi.spyOn(consoleData, 'getCluster').mockImplementation((id) => adapter.getCluster(id))
    try {
      const shell = await openShell()
      expect(detail).toHaveBeenCalledExactlyOnceWith('cluster-ok-mgmt', expect.any(AbortController))
      expect(screen.queryByText('Endpoint observed through the management plane')).not.toBeInTheDocument()
      release()
      if (status === 'resolved') {
        expect(await screen.findByText('Last observed: Endpoint observed through the management plane')).toBeInTheDocument()
        expect(document.querySelector('.title-actions .status')).toHaveTextContent('Unknown')
        expect(screen.getByText(/rev-new/)).toBeInTheDocument()
      } else {
        expect(await screen.findByRole('alert')).toHaveTextContent('Cluster detail is unavailable')
      }
      shell.run('clear')
      fireEvent.click(shell.getByRole('button', { name: 'ok evidence explain' }))
      expect(shellEntries(shell.log)).toEqual([
        entry('command', 'ok evidence explain'),
        entry('ai', status === 'resolved'
          ? 'This shell session holds readiness Unknown (last observed Failed) for ok-mgmt. Its 1 lifecycle stage(s) all report Ready; stages do not establish overall readiness.'
          : 'This shell session holds readiness Unknown (last observed Ready) for ok-mgmt. This shell session holds no lifecycle detail for ok-mgmt.'),
        proposal,
      ])
      shell.run('clear')
      fireEvent.click(shell.getByRole('button', { name: 'kubectl get clusterconditions -o wide' }))
      expect(shellEntries(shell.log)).toEqual([
        entry('command', 'kubectl get clusterconditions -o wide'),
        status === 'resolved'
          ? entry('output', 'This shell session holds the following lifecycle snapshot (Unknown (last observed Failed)):\nControl plane      Ready    Endpoint observed through the management plane')
          : entry('blocked', 'UNAVAILABLE · This shell session holds no lifecycle detail for ok-mgmt.'),
      ])
      shell.run('clear')
      shell.run('evidence')
      expect(shellEntries(shell.log)).toEqual([
        entry('command', 'evidence'),
        entry('output', `This shell session holds the following evidence snapshot:\nEVIDENCE     ${status === 'resolved' ? 'ev-ai-ready' : 'ev-mgmt-ready'}\nCONTRACT     platform.openkubes.io/v1alpha1\nREVISION     ${status === 'resolved' ? 'rev-new' : 'rev-7d2a9c'}\nREADINESS    Unknown (last observed ${status === 'resolved' ? 'Failed' : 'Ready'})\nSOURCE       bff`),
      ])
    } finally {
      release()
      observation.mockRestore()
      detail.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('deploys a verified Agent only through a conformant Worker Cluster review', async () => {
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(currentSnapshot())
    window.location.hash = '#/agents'
    await renderSignedIn()
    observation.mockRestore()
    expect(await screen.findByRole('heading', { name: 'AI Agents' })).toBeInTheDocument()
    expect(screen.getByText('Kagent Platform Operator')).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: /Deploy Agent/i })[0])
    expect(await screen.findByRole('heading', { name: /Deploy Kagent Platform Operator/i })).toBeInTheDocument()
    const target = screen.getByRole('radio', { name: /ok-ai/i })
    expect(document.querySelector('.fit-yes')).not.toBeNull()
    expect(target).toBeChecked()
    expect(screen.queryByRole('radio', { name: /ok-mgmt/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Review permissions/i }))
    expect(await screen.findByText('Review tools and permissions')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Generate claim/i }))
    expect(await screen.findByText('Review the generated AgentDeploymentClaim')).toBeInTheDocument()
    const simulate = screen.getByRole('button', { name: /Simulate deployment/i })
    expect(simulate).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(simulate).toBeEnabled()
    fireEvent.click(simulate)
    expect(await screen.findByText('Deployment journey validated')).toBeInTheDocument()
    expect(screen.getByText(/No Agent, namespace, credential, workload, or backend resource was created/i)).toBeInTheDocument()
  })

  it('shows the OK AI diagnostic preview without presenting it as verified or deployable', async () => {
    window.location.hash = '#/agents'
    await renderSignedIn()

    expect(await screen.findByRole('heading', { name: 'OK AI Diagnostic Agent' })).toBeInTheDocument()
    expect(screen.getByText('Demo Preview')).toBeInTheDocument()
    expect(screen.getByText(/Read-only; it does not change clusters or workloads/i)).toBeInTheDocument()
    expect(screen.getByText('Preview only · not deployed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Preview only/i })).toBeDisabled()
  })

  it('opens a persistent read-only OK AI Diagnostic widget and links answers to observed evidence', async () => {
    await renderSignedIn()

    fireEvent.click(screen.getByRole('button', { name: /Ask OK AI/i }))
    expect(screen.getByRole('dialog', { name: 'OK AI Diagnostic preview' })).toBeInTheDocument()
    expect(screen.getByText(/no live AI service or cluster actions are connected/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ok-shared status' }))
    expect(await screen.findByText(/ok-shared: Fixture snapshot.*Last observed: Unknown/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /View evidence · Shared services convergence/i }))
    expect(await screen.findByRole('heading', { name: 'Shared services convergence' })).toBeInTheDocument()
  })

  it('says plainly that cluster registration is not configured without the enrollment service and simulates nothing', async () => {
    window.location.hash = '#/register'
    await renderSignedIn()
    expect(await screen.findByRole('note', { name: 'Cluster registration not configured' })).toHaveTextContent('registration.enabled')
    expect(screen.queryByRole('button', { name: /Run safe discovery/i })).toBeNull()
    expect(document.body.textContent).not.toMatch(/NVKE|Simulated only/)
  })
})


it('shows unavailable observed metrics and no invented management plane for a tenant-only fleet', async () => {
  window.location.hash = '#/overview'
  const snapshot = currentSnapshot()
  snapshot.clusters = snapshot.clusters.filter((cluster) => cluster.id === 'cluster-ok-ai')
  snapshot.claims = []
  snapshot.evidence = snapshot.evidence.filter(item => item.cluster === 'ok-ai')
  snapshot.overview = {
    ...overviewExample.data as PlatformOverviewData,
    managementPlane: null,
    capabilities: { total: null, ready: null, pending: null, failed: null, unknown: null },
    workloadClaims: { total: null, ready: null, pending: null, failed: null, unknown: null },
    openFindings: { total: null, critical: null },
  }
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot)
  try {
    await renderSignedIn()
    // Configured categories with null values are genuine gaps; the cluster count stays observed.
    expect(await screen.findAllByText('Unavailable')).toHaveLength(3)
    const [clustersCard, ...metricCards] = document.querySelectorAll('.metric')
    expect(clustersCard.querySelector('strong')).toHaveTextContent('4')
    expect(clustersCard.querySelector('small')).toHaveTextContent('2 ready · 0 management plane')
    for (const card of metricCards) {
      expect(card.querySelector('strong')).toHaveTextContent('Unavailable')
      expect(card.querySelector('small')).toHaveTextContent('Not available while observations are incomplete')
    }
    expect(document.querySelector('.data-warning strong')).toHaveTextContent('Some platform observations are unavailable')
    expect(document.querySelector('.management-ribbon')).toBeNull()
    window.location.hash = '#/clusters'
    fireEvent(window, new Event('hashchange'))
    expect(await screen.findByRole('button', { name: 'Ready · 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Attention · 0' })).toBeInTheDocument()
    expect(document.querySelector('.management-row')).toBeNull()
  } finally {
    observation.mockRestore()
  }
})


describe('local-only W-JAX Console route', () => {
  it('offers no W-JAX navigation or Reader access in the default Console', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
    try {
      window.location.hash = '#/wjax'
      await renderSignedIn()
      expect(screen.queryByRole('link', { name: /W-JAX Local Kubernetes/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: /User & Project Management/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Local Kubernetes' })).not.toBeInTheDocument()
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  it('shows cluster freshness warnings with the W-JAX preview enabled', async () => {
    wjaxPreview.enabled = true
    window.location.hash = '#/clusters'
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue({
      ...platformFixture, source: 'bff', clusterListFreshness: 'Stale',
    })
    try {
      await renderSignedIn()
      expect(screen.getByRole('region', { name: 'W-JAX local kind lab' })).toBeInTheDocument()
      expect(screen.getByText('Some observations are stale')).toBeInTheDocument()
    } finally { observation.mockRestore() }
  })

  it('opens the opt-in read-only view from Console navigation', async () => {
    wjaxPreview.enabled = true
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({
      cluster: 'kind-wjax-demo', namespace: 'wjax-demo', mode: 'read-only-live',
      deployments: [{ name: 'wjax-nginx', desired: 2, ready: 2 }], pods: [],
    }) } as Response)
    try {
      await renderSignedIn()
      expect(screen.getByRole('link', { name: /User & Project Management/ })).toHaveAttribute('href', '#/users')
      window.location.hash = '#/wjax'
      fireEvent(window, new Event('hashchange'))
      expect(await screen.findByRole('heading', { name: 'Local Kubernetes' })).toBeInTheDocument()
      expect(await screen.findByText('wjax-nginx')).toBeInTheDocument()
      expect(screen.getByText('W-JAX local Reader · read-only Kubernetes observation')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Ask OK AI/ })).not.toBeInTheDocument()
      expect(fetcher).toHaveBeenCalledWith('/api/wjax-kind/snapshot', expect.objectContaining({ method: 'GET' }))
    } finally { fetcher.mockRestore() }
  })
})

 describe('Workspace preview navigation', () => {
  it('opens the workspace preview from the primary navigation', async () => {
    await renderSignedIn()
    fireEvent.click(screen.getByRole('link', { name: /Developer Workspaces/ }))
    expect(await screen.findByRole('heading', { name: 'Developer Workspaces' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Create Workspace/ })).toBeInTheDocument()
  })
})


describe('Identity & access preview navigation', () => {
  it('opens the read-only page directly, preserves workspace navigation and retains the Clusters lab link', async () => {
    wjaxPreview.enabled = true
    window.location.hash = '#/users'
    const request = vi.spyOn(globalThis, 'fetch')
    try {
      await renderSignedIn()
      expect(await screen.findByRole('heading', { name: 'User & Project Management' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /User & Project Management/ })).toHaveTextContent('Preview · identity & access')
      expect(screen.getByText('Fixture data · no target-cluster evidence')).toBeInTheDocument()
      const page = screen.getByRole('main')
      expect(within(page).queryByRole('textbox')).not.toBeInTheDocument()
      expect(within(page).queryByRole('combobox')).not.toBeInTheDocument()
      expect(page.querySelector('form')).toBeNull()
      fireEvent.click(screen.getByRole('link', { name: /Developer Workspaces/ }))
      expect(await screen.findByRole('heading', { name: 'Developer Workspaces' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Create Workspace/ })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('link', { name: /User & Project Management/ }))
      expect(await screen.findByRole('heading', { name: 'User & Project Management' })).toBeInTheDocument()
      expect(screen.getByText('Fixture data · no target-cluster evidence')).toBeInTheDocument()
      expect(request).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('link', { name: /Clusters/ }))
      expect(await screen.findByRole('link', { name: /View Deployments & Pods/ })).toHaveAttribute('href', '#/wjax')
    } finally { request.mockRestore() }
  })

  it('does not expose the users route when the local preview is disabled', async () => {
    window.location.hash = '#/users'
    await renderSignedIn()
    expect(screen.queryByRole('heading', { name: 'User & Project Management' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /User & Project Management/ })).not.toBeInTheDocument()
  })
})

describe('Collapsible navigation and platform Settings', () => {
  it('places Settings directly above the account, opens it independent of any cluster, and asks no server', async () => {
    const request = vi.spyOn(globalThis, 'fetch')
    try {
      await renderSignedIn()
      const settings = screen.getByRole('link', { name: /^Settings/ })
      expect(settings).toHaveAttribute('href', '#/settings')
      const account = screen.getByRole('button', { name: /Sign out of OpenKubes Console/i })
      expect(settings.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const primary = within(screen.getByRole('navigation', { name: 'Primary navigation' })).getAllByRole('link').at(-1)!
      expect(primary.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      fireEvent.click(settings)
      expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'OK AI' })).toBeInTheDocument()
      expect(settings).toHaveAttribute('aria-current', 'page')
      expect(document.title).toMatch(/^Settings · /)
      expect(request).not.toHaveBeenCalled()
    } finally { request.mockRestore() }
  })

  // Console v1.2.4 WP03 (V1, V2, V5): the footer names the verified release or says "Development build".
  it('shows the release at the bottom of the navigation, and as the logo tooltip when collapsed', async () => {
    const block = document.createElement('script')
    block.type = 'application/json'
    block.id = 'ok-console-installation'
    block.textContent = JSON.stringify({ schema: 'openkubes.console.installation/v1', branding: null, release: '1.2.4' })
    document.head.append(block)
    try {
      await renderSignedIn()
      const sidebar = screen.getByRole('complementary')
      expect(within(sidebar).getByText('OpenKubes Console v1.2.4')).toHaveClass('sidebar-release')
      expect(sidebar.lastElementChild).toHaveTextContent('OpenKubes Console v1.2.4')
      expect(sidebar.querySelector('.brand img')).not.toHaveAttribute('title')
      fireEvent.click(screen.getByRole('button', { name: 'Collapse navigation' }))
      expect(sidebar.querySelector('.brand img')).toHaveAttribute('title', 'OpenKubes Console v1.2.4')
    } finally { block.remove() }
  })

  it('says "Development build" without verified release data', async () => {
    await renderSignedIn()
    expect(within(screen.getByRole('complementary')).getByText('OpenKubes Console · Development build')).toBeInTheDocument()
    expect(screen.queryByText(/OpenKubes Console v\d/)).toBeNull()
  })

  it('collapses to icons and back; every entry keeps its accessible name', async () => {
    await renderSignedIn()
    const sidebar = screen.getByRole('complementary')
    const toggle = screen.getByRole('button', { name: 'Collapse navigation' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(sidebar).toHaveClass('sidebar--collapsed')
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toHaveAttribute('aria-expanded', 'false')
    expect(within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('link', { name: /Add-ons/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Settings/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sign out of OpenKubes Console/i })).toBeInTheDocument()
    // The preference (only this flag) survives a reload; expanding removes it.
    expect({ ...localStorage }).toEqual({ 'openkubes-console.sidebar-collapsed': 'true' })
    cleanup()
    await renderSignedIn()
    expect(screen.getByRole('complementary')).toHaveClass('sidebar--collapsed')
    fireEvent.click(screen.getByRole('button', { name: 'Expand navigation' }))
    expect(screen.getByRole('complementary')).not.toHaveClass('sidebar--collapsed')
    expect(localStorage.length).toBe(0)
  })
})

describe('Add-ons navigation', () => {
  it('keeps a permanent Add-ons entry after the primary pages and above the account area', async () => {
    const request = vi.spyOn(globalThis, 'fetch')
    try {
      await renderSignedIn()
      const navigation = screen.getByRole('navigation', { name: 'Primary navigation' })
      const links = within(navigation).getAllByRole('link')
      const addOns = within(navigation).getByRole('link', { name: /Add-ons/ })
      expect(links.at(-1)).toBe(addOns)
      expect(addOns).toHaveAttribute('href', '#/addons')
      expect(addOns).toHaveTextContent('Built-in extensions')
      const account = screen.getByRole('button', { name: /Sign out of OpenKubes Console/i })
      expect(addOns.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      fireEvent.click(addOns)
      expect(await screen.findByRole('heading', { level: 1, name: 'Add-ons' })).toBeInTheDocument()
      expect(addOns).toHaveAttribute('aria-current', 'page')
      expect(document.title).toMatch(/^Add-ons · /)
      expect(request).not.toHaveBeenCalled()
    } finally { request.mockRestore() }
  })

  it('opens the Resource Explorer from the catalog with the Pods the snapshot released', async () => {
    const snapshot = currentSnapshot()
    const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
    snapshot.overview!.workloadInventory = {
      schema: 'openkubes.workload-inventory/v1', clusterId: shared.id, status: 'observed', observedAt: snapshot.generatedAt, deployments: [{
        name: 'console-host', namespace: 'observations', uid: 'console-host-uid', resourceVersion: '19', readiness: 'Ready',
        desiredReplicas: 1, availableReplicas: 1, events: null,
        replicaSets: [{ name: 'console-host-rs', uid: 'console-host-rs-uid', resourceVersion: '20', readiness: 'Ready' }],
        pods: [{ name: 'console-host-pod', uid: 'console-host-pod-uid', resourceVersion: '21', replicaSet: 'console-host-rs',
          replicaSetUid: 'console-host-rs-uid', phase: 'Running', readiness: 'Ready', events: null,
          containers: [{ name: 'console', state: 'running', reason: null, ready: true, restartCount: 0 }] }],
      }],
    }
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
    // The Explorer reads the selected cluster's inventory itself (resource inventory, or this workload inventory).
    const read = consoleData.getResourceInventory
    consoleData.getResourceInventory = async clusterId => ({ workload: clusterId === shared.id ? snapshot.overview!.workloadInventory : undefined })
    try {
      window.location.hash = '#/addons'
      await renderSignedIn()
      const navigation = screen.getByRole('navigation', { name: 'Primary navigation' })
      fireEvent.click(await screen.findByRole('link', { name: 'Open Resource Explorer' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'Resource Explorer' })).toBeInTheDocument()
      // A promoted add-on is its own current page; the catalog entry is not highlighted.
      expect(within(navigation).getByRole('link', { name: /^Resource Explorer/ })).toHaveAttribute('aria-current', 'page')
      expect(within(navigation).getByRole('link', { name: /Add-ons/ })).not.toHaveAttribute('aria-current')
      expect(screen.getByText('Resource Explorer', { selector: '.breadcrumbs strong' })).toBeInTheDocument()
      expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveValue(shared.id)
      expect(await screen.findByRole('button', { name: 'console-host-pod' })).toBeInTheDocument()

      // Exact routing: a trailing segment opens no add-on.
      window.location.hash = '#/addons/resource-explorer/extra'; fireEvent(window, new Event('hashchange'))
      expect(await screen.findByText('This add-on is not part of this Console release.')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Resource Explorer', level: 1 })).not.toBeInTheDocument()
      expect(within(navigation).getByRole('link', { name: /Add-ons/ })).toHaveAttribute('aria-current', 'page')
    } finally { observation.mockRestore(); consoleData.getResourceInventory = read }
  })

  it('opens the catalog directly from its route', async () => {
    window.location.hash = '#/addons'
    await renderSignedIn()
    expect(await screen.findByRole('heading', { level: 1, name: 'Add-ons' })).toBeInTheDocument()
  })
})

it.each(['mixed', 'envelope', 'capability', 'unloaded-capability', 'missing-detail'] as const)('per-cluster %s rows and cards preserve the list banner', async scenario => {
  dataMode.value = 'bff'
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness: 'Current', clusterListFreshness: 'Stale', warnings: [] })
  data.clusters = ['fresh', 'stale'].map(name => ({ ...data.clusters[0], id: `cluster-${name}`, name, evidenceId: `ev-${name}`, readiness: 'Ready', freshness: name === 'fresh' ? scenario === 'missing-detail' ? 'Unknown' : 'Current' : 'Stale',
    capabilityDetails: name === 'fresh' ? [{ id: 'cap-own', name: 'Own', readiness: 'Ready', evidenceId: 'ev-cap' }] : [] }))
  data.evidence = [
    ...data.clusters.map(cluster => ({ ...data.evidence[0], id: cluster.evidenceId, cluster: cluster.id, outcome: 'Ready' as const, immutable: false, freshness: scenario === 'envelope' ? 'Stale' as const : cluster.name === 'fresh' ? 'Current' as const : 'Stale' as const })),
    { ...data.evidence[0], id: 'ev-cap', cluster: 'cluster-fresh', outcome: 'Ready' as const, immutable: false, freshness: scenario === 'capability' || scenario === 'envelope' ? 'Stale' as const : 'Current' as const },
  ].filter(item => scenario !== 'unloaded-capability' || item.id !== 'ev-cap')
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(data)
  try {
    await renderSignedIn()
    const current = scenario === 'mixed' || scenario === 'unloaded-capability'
    const card = document.querySelectorAll('.cluster-card')[0]
    expect(card).toHaveTextContent(current ? 'Current observation' : scenario === 'missing-detail' ? 'Observation unavailable' : 'Last observed')
    expect(card.querySelectorAll('.live-dot')).toHaveLength(current ? 1 : 0)
    // The cluster count remains suppressed by the list aggregate even with a current row. Without an overview
    // projection no metric category is configured, so no other card is shown.
    expect([...document.querySelectorAll('.metrics-grid .metric > strong')].map(item => item.textContent)).toEqual(['Unavailable'])
    window.location.hash = '#/clusters'; fireEvent(window, new Event('hashchange'))
    await screen.findByText('Some observations are stale')
    const fresh = screen.getByRole('button', { name: 'Open fresh' }).closest('.table-row')!
    const stale = screen.getByRole('button', { name: 'Open stale' }).closest('.table-row')!
    expect(fresh).toHaveTextContent(current ? 'Current observation' : scenario === 'missing-detail' ? 'Observation unavailable' : 'Last observed')
    expect(fresh.querySelectorAll('.live-dot')).toHaveLength(current ? 1 : 0)
    expect(stale).toHaveTextContent('Unknown'); expect(stale).toHaveTextContent('Last observed')
    expect(stale.querySelectorAll('.live-dot')).toHaveLength(0)
  } finally { observation.mockRestore() }
})

// Explicit current BFF control, independent of browser fixture defaults.
function currentSnapshot() {
  const snapshot = structuredClone(platformFixture)
  snapshot.source = 'bff'
  snapshot.freshness = 'Current'
  snapshot.clusterListFreshness = 'Current'
  for (const cluster of snapshot.clusters) { cluster.freshness = 'Current'; cluster.readiness = 'Ready' }
  for (const claim of snapshot.claims) claim.readiness = 'Ready'
  for (const evidence of snapshot.evidence) { evidence.freshness = 'Current'; evidence.outcome = 'Ready'; evidence.immutable = false }
  snapshot.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  return snapshot
}

it('shows Current BFF metric totals and notes', async () => {
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(currentSnapshot())
  try {
    await renderSignedIn()
    const metrics = await screen.findByRole('region', { name: 'Platform metrics' })
    expect([...metrics.querySelectorAll('.metric > strong')].map(item => item.textContent)).toEqual(['4', '7', '3', '2'])
    expect([...metrics.querySelectorAll('.metric > small')].map(item => item.textContent)).toEqual(['2 ready · 1 management plane', '5 conformant · 2 converging', '1 ready · 2 in progress', '0 critical policy violations'])
  } finally { observation.mockRestore() }
})

it('has no conformant Agent target in browser fixture mode', async () => {
  window.location.hash = '#/agents'
  await renderSignedIn()
  fireEvent.click(screen.getAllByRole('button', { name: /Deploy Agent/i })[0])
  expect(await screen.findByRole('heading', { name: /Deploy Kagent Platform Operator/i })).toBeInTheDocument()
  expect(document.querySelector('.fit-yes')).toBeNull()
  expect(screen.getAllByText('Observation unavailable · readiness Unknown').length).toBeGreaterThan(0)
})

it('shows zero management plane for a Current BFF tenant fleet with available metrics', async () => {
  const snapshot = currentSnapshot()
  snapshot.clusters = snapshot.clusters.filter(cluster => cluster.name === 'ok-ai')
  snapshot.claims = []
  snapshot.evidence = snapshot.evidence.filter(item => item.cluster === 'ok-ai')
  snapshot.overview!.managementPlane = null
  snapshot.overview!.clusters = { total: 1, ready: 1, pending: 0, failed: 0, unknown: 0 }
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot)
  try {
    await renderSignedIn()
    expect(await screen.findByText('1 ready · 0 management plane')).toBeInTheDocument()
    expect(document.querySelector('.metrics-grid .metric > strong')).toHaveTextContent('1')
    expect(document.querySelector('.management-ribbon')).toBeNull()
  } finally { observation.mockRestore() }
})

it('filters and sorts the cluster inventory using the readiness visible to the user', async () => {
  const snapshot = currentSnapshot()
  snapshot.clusters[0].freshness = 'Stale'
  snapshot.clusters[3].freshness = 'Unknown'
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot)
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    const search = screen.getByRole('textbox', { name: 'Search clusters' })
    const rowActions = () => within(screen.getByRole('table', { name: 'Cluster inventory' }))
      .getAllByRole('button', { name: /^Open / }).map(action => action.getAttribute('aria-label'))
    expect(rowActions()).toEqual(['Open edge-07', 'Open ok-ai', 'Open ok-mgmt', 'Open ok-shared'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort by' }), { target: { value: 'Freshness' } })
    expect(rowActions()).toEqual(['Open ok-ai', 'Open ok-shared', 'Open ok-mgmt', 'Open edge-07'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort by' }), { target: { value: 'Readiness' } })
    expect(rowActions()).toEqual(['Open ok-ai', 'Open ok-shared', 'Open edge-07', 'Open ok-mgmt'])
    fireEvent.click(screen.getByRole('button', { name: 'Ready · 2' }))
    expect(rowActions()).toEqual(['Open ok-ai', 'Open ok-shared'])
    fireEvent.change(search, { target: { value: '  FRA ' } })
    expect(rowActions()).toEqual(['Open ok-ai'])
    fireEvent.click(screen.getByRole('button', { name: 'Attention · 1' }))
    expect(rowActions()).toEqual(['Open ok-mgmt'])
    expect(screen.getByRole('table')).toHaveTextContent('Last observed')
    expect(screen.getByRole('table')).toHaveTextContent('Unknown')
    fireEvent.change(search, { target: { value: 'OPENstack' } })
    expect(screen.getByRole('heading', { name: 'No clusters match' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'All · 1' }))
    expect(rowActions()).toEqual(['Open ok-shared'])
  } finally { observation.mockRestore() }
})

it('explains unverified management lifecycle alongside current Kubernetes evidence', async () => {
  const snapshot = currentSnapshot()
  const management = snapshot.clusters.find(cluster => cluster.name === 'ok-mgmt')!
  const evidence = snapshot.evidence.find(item => item.id === management.evidenceId)!
  Object.assign(management, { compatibility: 'Read only', readiness: 'Unknown', evidenceId: 'ev-ok-mgmt-external-observation' })
  evidence.id = management.evidenceId
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    const row = screen.getByRole('button', { name: 'Open ok-mgmt' }).closest('[role="row"]')!
    expect(within(row as HTMLElement).getByText('Unknown', { exact: true })).toBeVisible()
    expect(within(row as HTMLElement).getByText('Lifecycle unverified')).toBeVisible()
    expect(within(row as HTMLElement).getByText('Current observation')).toBeVisible()
  } finally { observation.mockRestore() }
})

it('puts the cluster filter before live workloads and keeps cards and counts in the selected scope', async () => {
  const snapshot = currentSnapshot()
  const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
  const management = snapshot.clusters.find(cluster => cluster.name === 'ok-mgmt')!
  snapshot.overview!.workloadInventory = {
    schema: 'openkubes.workload-inventory/v1', clusterId: shared.id, status: 'observed', observedAt: snapshot.generatedAt,
    deployments: [{
      name: 'ok-console', namespace: 'openkubes-console', uid: 'console-deployment', resourceVersion: '19',
      desiredReplicas: 2, availableReplicas: 2, readiness: 'Ready', replicaSets: [], pods: [], events: null,
    }],
  }
  snapshot.claims = [
    { ...snapshot.claims[0], id: 'shared-placement', kind: 'Observed Deployment', name: 'openkubes-console/ok-console', targetCluster: shared.id },
    { ...snapshot.claims[0], id: 'management-placement', name: 'management-placement', targetCluster: management.id },
  ]
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  try {
    window.location.hash = '#/workloads'
    await renderSignedIn()
    const filter = screen.getByRole('combobox', { name: 'Filter workloads by cluster' })
    const inventory = screen.getByRole('region', { name: 'Live Kubernetes workload inventory' })
    expect(filter.compareDocumentPosition(inventory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(filter).getAllByRole('option').map(option => option.textContent))
      .toEqual(['All clusters', 'edge-07', 'ok-ai', 'ok-mgmt', 'ok-shared'])
    expect(screen.getByText('2 workloads shown')).toBeVisible()
    expect(within(inventory).getByRole('heading', { name: 'Live Kubernetes inventory on ok-shared' })).toBeVisible()
    expect(screen.getByRole('note')).toHaveTextContent('Detailed live inventory is shown one cluster at a time')
    expect(screen.getByRole('note')).toHaveTextContent("open the cluster's Workloads tab")

    fireEvent.change(filter, { target: { value: 'ok-mgmt' } })
    expect(screen.queryByRole('region', { name: 'Live Kubernetes workload inventory' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Detailed live inventory is shown one cluster at a time/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'management-placement' })).toBeVisible()
    expect(screen.getByText('1 workload shown')).toBeVisible()

    fireEvent.change(filter, { target: { value: 'ok-shared' } })
    expect(screen.getAllByRole('button', { name: /^ok-console Deployment · openkubes-console/ })).toHaveLength(1)
    expect(screen.queryByRole('heading', { name: 'openkubes-console/ok-console' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'management-placement' })).not.toBeInTheDocument()
    expect(screen.getByText('1 workload shown')).toBeVisible()
  } finally { observation.mockRestore() }
})

it('keeps the cluster controls and focus when returning from details in fixture mode', async () => {
  window.location.hash = '#/clusters'
  await renderSignedIn()
  const search = screen.getByRole('textbox', { name: 'Search clusters' })
  fireEvent.change(search, { target: { value: 'shared' } })
  fireEvent.click(screen.getByRole('button', { name: 'Attention · 1' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Sort by' }), { target: { value: 'Freshness' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open ok-shared' }))
  expect(await screen.findByRole('heading', { name: 'ok-shared', level: 1 })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))
  expect(screen.getByRole('textbox', { name: 'Search clusters' })).toHaveValue('shared')
  expect(screen.getByRole('button', { name: 'Attention · 1' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('combobox', { name: 'Sort by' })).toHaveValue('Freshness')
  expect(screen.getByRole('button', { name: 'Open ok-shared' })).toHaveFocus()
})

it('gives cluster details their own address that survives a reload', async () => {
  window.location.hash = '#/clusters'
  await renderSignedIn()
  fireEvent.click(screen.getByRole('button', { name: 'Open ok-shared' }))
  expect(await screen.findByRole('heading', { name: 'ok-shared', level: 1 })).toBeInTheDocument()
  await waitFor(() => expect(window.location.hash).toBe('#/clusters/cluster-ok-shared'))
  cleanup()
  // A reload, bookmark or shared link opens the same detail once the session's catalogue is loaded.
  await renderSignedIn()
  expect(await screen.findByRole('heading', { name: 'ok-shared', level: 1 })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))
  await waitFor(() => expect(window.location.hash).toBe('#/clusters'))
  expect(screen.getByRole('heading', { name: 'Clusters', level: 1 })).toBeInTheDocument()
})

it('falls back to the cluster list for an address this session cannot see', async () => {
  window.location.hash = '#/clusters/cluster-not-released'
  await renderSignedIn()
  await waitFor(() => expect(window.location.hash).toBe('#/clusters'))
  expect(await screen.findByText('That cluster is not available in this session.')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'cluster-not-released' })).toBeNull()
})

it('shows a cluster-specific Virtual Machines tab only when that cluster reports VM inventory', async () => {
  const snapshot = currentSnapshot()
  const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
  const schema = 'openkubes.virtual-machine-inventory/v1' as const
  const inventories: Record<string, import('../bff/virtualMachineInventory.mjs').VirtualMachineInventory | undefined> = {
    [shared.id]: { schema, clusterId: shared.id, status: 'observed', observedAt: snapshot.generatedAt, virtualMachines: [] },
  }
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  const read = vi.fn(async (id: string) => inventories[id])
  consoleData.getVirtualMachineInventory = read
  const setting = vmSetting(true)
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-shared' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Virtual Machines' }))
    expect(screen.getByText('No virtual machines were observed in the configured namespaces.')).toBeVisible()
    expect(read).toHaveBeenCalledWith(shared.id, expect.any(AbortController))
    fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-mgmt' }))
    const mgmt = snapshot.clusters.find(cluster => cluster.name === 'ok-mgmt')!
    await waitFor(() => expect(read).toHaveBeenCalledWith(mgmt.id, expect.any(AbortController)))
    expect(screen.queryByRole('tab', { name: 'Virtual Machines' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))

    inventories[shared.id] = { schema, clusterId: shared.id, status: 'unavailable' }
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-shared' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Virtual Machines' }))
    expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  } finally {
    setting.mockRestore()
    observation.mockRestore()
    delete consoleData.getVirtualMachineInventory
  }
})

it.each(['overview', 'observability', 'resource-explorer', 'resource-map', 'security-posture'])(
  'keeps the validated Producer inventory visible in %s with a lowercase event reason', async view => {
    const { resourceInventoryFixture } = await import('./addons/resourceExplorer/fixture')
    const { normalizeResourceInventory } = await import('../bff/resourceInventory.mjs')
    const snapshot = currentSnapshot()
    const cluster = snapshot.clusters[0]
    const raw = resourceInventoryFixture(cluster.id, snapshot.generatedAt)
    raw.kinds.events.items[0].reason = 'controller.sync'
    const resources = normalizeResourceInventory(raw)
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
    const read = consoleData.getResourceInventory
    consoleData.getResourceInventory = async id => id === cluster.id ? { resources } : {}
    try {
      window.location.hash = view === 'overview' ? '#/overview' : `#/addons/${view}?cluster=${cluster.id}`
      await renderSignedIn()
      if (view === 'overview') {
        const row = await screen.findByRole('row', { name: new RegExp(cluster.name) })
        await waitFor(() => expect(row).toHaveTextContent('2 / 3'))
      } else if (view === 'observability') {
        expect(await screen.findByRole('article', { name: 'Pods running' })).toHaveTextContent('5/7')
      } else if (view === 'resource-explorer') {
        expect(await screen.findByRole('button', { name: 'Pods 7' })).toBeVisible()
      } else if (view === 'resource-map') {
        expect(await screen.findByRole('group', { name: /^Resource map of / })).toBeVisible()
      } else {
        expect(await screen.findByRole('article', { name: 'Namespaces without enforced Pod Security' })).toHaveTextContent('3/3')
      }
    } finally { observation.mockRestore(); consoleData.getResourceInventory = read }
  },
)

it('uses current resource counts when the legacy inventory is unavailable, without inventing ownership', async () => {
  const { resourceInventoryFixture } = await import('./addons/resourceExplorer/fixture')
  const snapshot = currentSnapshot()
  const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
  snapshot.overview!.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId: shared.id, status: 'unavailable' }
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  const read = consoleData.getResourceInventory
  const resources = resourceInventoryFixture(shared.id, snapshot.generatedAt)
  resources.kinds.pods = { status: 'withheld', truncated: false, items: [] }
  resources.kinds.deployments.truncated = true
  consoleData.getResourceInventory = async id => id === shared.id ? { resources } : {}
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-shared' }))
    expect(await screen.findByText('Summary')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Workloads' }))
    const panel = within(screen.getByRole('tabpanel', { name: 'Workloads' }))
    expect(panel.getByText('Workload summary')).toBeVisible()
    expect(panel.getByText('Pods').closest('article')).toHaveTextContent('Hidden')
    expect(panel.getByText('Deployments').closest('article')).toHaveTextContent('list limit reached')
    expect(panel.queryByText('Nodes')).not.toBeInTheDocument()
  } finally { observation.mockRestore(); consoleData.getResourceInventory = read }
})

it('shows a cluster Workloads tab from the existing inventory paths only when the cluster reports one', async () => {
  // Legacy-only Producer. Do not mix in the fixture adapter's default resource inventory.
  const resources = consoleData.getResourceInventory
  consoleData.getResourceInventory = async () => ({})
  const snapshot = currentSnapshot()
  const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
  const ai = snapshot.clusters.find(cluster => cluster.name === 'ok-ai')!
  const schema = 'openkubes.workload-inventory/v1' as const
  const deployment = (name: string) => ({
    name, namespace: 'observations', uid: `${name}-uid`, resourceVersion: '19', desiredReplicas: 1, availableReplicas: 1,
    readiness: 'Ready' as const, replicaSets: [], pods: [], events: null,
  })
  snapshot.overview!.workloadInventory = {
    schema, clusterId: shared.id, status: 'observed', observedAt: snapshot.generatedAt, deployments: [deployment('console-host')],
  }
  const inventories: Record<string, WorkloadInventory | undefined> = {
    [ai.id]: { schema, clusterId: ai.id, status: 'observed', observedAt: snapshot.generatedAt, deployments: [deployment('ai-observer')] },
  }
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  const read = vi.fn(async (id: string) => inventories[id])
  consoleData.getWorkloadInventory = read
  const tabNames = () => screen.getAllByRole('tab').map(tab => tab.textContent)
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    // The primary cluster's inventory comes with the overview; no per-cluster read is made.
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-shared' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Workloads' }))
    expect(tabNames().slice(0, 5)).toEqual(['Overview', 'Lifecycle', 'Capabilities', 'Evidence', 'Workloads'])
    const panel = within(screen.getByRole('tabpanel', { name: 'Workloads' }))
    expect(panel.getByRole('heading', { name: 'Live Kubernetes inventory on ok-shared' })).toBeVisible()
    expect(panel.getByRole('button', { name: /^console-host Deployment · observations/ })).toBeVisible()
    expect(panel.getByText('1 of 1')).toBeVisible()
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))

    // Other clusters use the per-cluster read path.
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-ai' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Workloads' }))
    expect(read).toHaveBeenCalledWith(ai.id, expect.any(AbortController))
    const remote = within(screen.getByRole('tabpanel', { name: 'Workloads' }))
    expect(remote.getByRole('button', { name: /^ai-observer Deployment · observations/ })).toBeVisible()
    expect(remote.queryByRole('button', { name: /^console-host/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))

    // A cluster without an inventory has no Workloads tab.
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-mgmt' }))
    await screen.findByRole('tab', { name: 'Overview' })
    expect(screen.queryByRole('tab', { name: 'Workloads' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← All clusters' }))

    // A reported unavailable inventory keeps the tab and stays explicit.
    inventories[ai.id] = { schema, clusterId: ai.id, status: 'unavailable' }
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-ai' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Workloads' }))
    expect(screen.getByRole('heading', { name: 'Workload inventory unavailable' })).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Live Kubernetes workload inventory' })).not.toBeInTheDocument()
  } finally {
    consoleData.getResourceInventory = resources
    observation.mockRestore()
    delete consoleData.getWorkloadInventory
  }
})

it('ends the session when a cluster Workloads read is unauthenticated', async () => {
  const snapshot = currentSnapshot()
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  consoleData.getWorkloadInventory = vi.fn(async () => { throw new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false) })
  try {
    window.location.hash = '#/clusters'
    await renderSignedIn()
    fireEvent.click(await screen.findByRole('button', { name: 'Open ok-ai' }))
    expect(await screen.findByRole('button', { name: /Continue with OpenKubes Identity/i })).toBeInTheDocument()
  } finally {
    observation.mockRestore()
    delete consoleData.getWorkloadInventory
  }
})

it('lists Virtual Machines between Clusters and Resource Explorer once shown, and distinguishes every inventory state', async () => {
  const snapshot = currentSnapshot()
  const [first, second, ...others] = snapshot.clusters
  const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
  type Inventory = import('../bff/virtualMachineInventory.mjs').VirtualMachineInventory
  let answer: (id: string) => Promise<Inventory | undefined> = async () => undefined
  consoleData.getVirtualMachineInventory = vi.fn((id: string) => answer(id))
  dataMode.value = 'bff'
  const setting = vmSetting(true)
  const page = async () => {
    cleanup()
    window.location.hash = '#/virtual-machines'
    await renderSignedIn()
    return screen.getByRole('navigation')
  }
  try {
    // No cluster reports an inventory: the entry stays, reads happen only on the page, and the state is explicit.
    window.location.hash = '#/overview'
    await renderSignedIn()
    await within(screen.getByRole('navigation')).findByRole('link', { name: /Virtual Machines/ })
    const index = (name: string) => within(screen.getByRole('navigation')).getAllByRole('link')
      .map(link => link.textContent ?? '').findIndex(label => label.startsWith(name))
    expect(index('Clusters')).toBeLessThan(index('Virtual Machines'))
    expect(index('Virtual Machines')).toBeLessThan(index('Resource Explorer'))
    expect(consoleData.getVirtualMachineInventory).not.toHaveBeenCalled()
    await page()
    expect(await screen.findByRole('heading', { name: 'No VM inventory reported' })).toBeVisible()
    expect(consoleData.getVirtualMachineInventory).toHaveBeenCalledTimes(snapshot.clusters.length)

    // Access denied for every cluster.
    answer = async () => { throw new ConsoleDataError('Forbidden', 'FORBIDDEN', false) }
    await page()
    expect(await screen.findByRole('heading', { name: 'VM inventory access denied' })).toBeVisible()

    // An unavailable observation takes precedence and names the cluster.
    answer = async (id) => id === first.id ? { schema: 'openkubes.virtual-machine-inventory/v1', clusterId: id, status: 'unavailable' } : undefined
    await page()
    expect(await screen.findByRole('heading', { name: 'VM inventory unavailable' })).toBeVisible()
    expect(screen.getByText(new RegExp(`unavailable for ${first.name}`))).toBeVisible()

    // An empty inventory, with the other clusters' states listed beside it; the OpenKubes VM filter is the default.
    answer = async (id) => {
      if (id === first.id) return { schema: 'openkubes.virtual-machine-inventory/v1', clusterId: id, status: 'observed', observedAt: snapshot.generatedAt, virtualMachines: [] }
      if (id === second.id) throw new ConsoleDataError('Forbidden', 'FORBIDDEN', false)
      return undefined
    }
    await page()
    expect(await screen.findByText('No virtual machines were observed in the configured namespaces.')).toBeVisible()
    expect(screen.getByRole('button', { name: /^OpenKubes VM/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(`VM inventory access denied for ${second.name}. Their virtual machines are not included.`)).toBeVisible()
    if (others.length) expect(screen.getByText(new RegExp(`No VM inventory reported by ${others.map(cluster => cluster.name).join(', ')}`))).toBeVisible()
  } finally {
    setting.mockRestore()
    observation.mockRestore()
    delete consoleData.getVirtualMachineInventory
    dataMode.value = 'fixture'
  }
})

// WP02 (F06), acceptance A1, A6 and A7 in the browser: off or unknown hides the entry, the route, the cluster tab and every
// VM request; turning it off while the page is open stops VM reads and returns to Overview.
describe('Show Virtual Machines (WP02)', () => {
  const vmSnapshot = () => {
    const snapshot = currentSnapshot()
    const shared = snapshot.clusters.find(cluster => cluster.name === 'ok-shared')!
    const read = vi.fn(async (id: string) => id === shared.id
      ? { schema: 'openkubes.virtual-machine-inventory/v1' as const, clusterId: id, status: 'observed' as const, observedAt: snapshot.generatedAt, virtualMachines: [] }
      : undefined)
    return { snapshot, read }
  }

  for (const state of [false, 'error'] as const) {
    it(`${state === 'error' ? 'A7 a failed read' : 'A1 off'}: no entry, no route, no cluster tab and no VM request`, async () => {
      const { snapshot, read } = vmSnapshot()
      const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
      consoleData.getVirtualMachineInventory = read
      dataMode.value = 'bff'
      const setting = vmSetting(state)
      try {
        window.location.hash = '#/virtual-machines'
        await renderSignedIn()
        await waitFor(() => expect(setting).toHaveBeenCalledWith('/api/console/v0/settings/platform', expect.anything()))
        expect(await screen.findByRole('heading', { name: /^Welcome to/ })).toBeInTheDocument()
        expect(within(screen.getByRole('navigation')).queryByRole('link', { name: /Virtual Machines/ })).toBeNull()
        fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name: /Clusters/ }))
        fireEvent.click(await screen.findByRole('button', { name: 'Open ok-shared' }))
        expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument()
        expect(screen.queryByRole('tab', { name: 'Virtual Machines' })).toBeNull()
        expect(read).not.toHaveBeenCalled()
      } finally {
        setting.mockRestore()
        observation.mockRestore()
        delete consoleData.getVirtualMachineInventory
        dataMode.value = 'fixture'
      }
    })
  }

  it('prototype sign-in has no server-side setting: it sends no settings request and shows no VMs', async () => {
    const { snapshot, read } = vmSnapshot()
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
    consoleData.getVirtualMachineInventory = read
    dataMode.value = 'bff'
    const request = vi.spyOn(globalThis, 'fetch')
    try {
      window.location.hash = '#/virtual-machines'
      await renderSignedIn()
      expect(await screen.findByRole('heading', { name: /^Welcome to/ })).toBeInTheDocument()
      window.dispatchEvent(new Event('focus'))
      expect(request.mock.calls.filter(([input]) => String(input).includes('/settings/platform'))).toEqual([])
      expect(within(screen.getByRole('navigation')).queryByRole('link', { name: /Virtual Machines/ })).toBeNull()
      expect(read).not.toHaveBeenCalled()
    } finally {
      request.mockRestore()
      observation.mockRestore()
      delete consoleData.getVirtualMachineInventory
      dataMode.value = 'fixture'
    }
  })

  it('A6: switched off elsewhere, an open page re-reads on focus, returns to Overview and stops reading VMs', async () => {
    const { snapshot, read } = vmSnapshot()
    const observation = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot)
    consoleData.getVirtualMachineInventory = read
    dataMode.value = 'bff'
    let show = true
    const setting = vmSetting(() => show)
    try {
      window.location.hash = '#/virtual-machines'
      await renderSignedIn()
      expect(await screen.findByText('No virtual machines were observed in the configured namespaces.')).toBeVisible()
      const reads = read.mock.calls.length
      expect(reads).toBeGreaterThan(0)
      show = false
      act(() => { window.dispatchEvent(new Event('focus')) })
      expect(await screen.findByRole('heading', { name: /^Welcome to/ })).toBeInTheDocument()
      expect(within(screen.getByRole('navigation')).queryByRole('link', { name: /Virtual Machines/ })).toBeNull()
      expect(screen.queryByText('No virtual machines were observed in the configured namespaces.')).toBeNull()
      expect(read.mock.calls.length).toBe(reads)
    } finally {
      setting.mockRestore()
      observation.mockRestore()
      delete consoleData.getVirtualMachineInventory
      dataMode.value = 'fixture'
    }
  })
})
