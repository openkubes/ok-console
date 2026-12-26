import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleAuthClient } from './auth/authClient'
import type { PrototypeSession } from './auth/AuthEntry'

// Console v0.1.1: the OK AI Hub is discoverable in the primary navigation of product builds. Without a usable OKAI backend it
// shows a static landing; the live Hub still needs the server policy (observedOkai) and the session readiness probe.
vi.mock('./data/consoleData', async (importOriginal) => {
  const original = await importOriginal<typeof import('./data/consoleData')>()
  return { ...original, consoleDataMode: 'fixture', consoleData: original.createConsoleData('fixture') }
})

const SCENARIOS = '/api/console/v0/investigations/scenarios'
const policy = (observedOkai: boolean) => ({ schema: 'openkubes.console.deployment-policy/v1', policy: 'default', clusterLifecycle: true, ...(observedOkai ? { observedOkai: true } : {}) })
const scenarioList = { apiVersion: 'console.openkubes.io/v0alpha1', kind: 'InvestigationScenarioList',
  data: { provider: 'ollama', model: 'qwen2.5', scenarios: [{ id: 'observed-1', evidenceMode: 'observed' }] } }
type Reply = () => Promise<Response>
const serve = (reply: Reply) => {
  const fetch = vi.fn(async (url: string) => url === SCENARIOS ? reply() : new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
const authWith = (session: PrototypeSession): ConsoleAuthClient => ({
  mode: 'local', restoreSession: vi.fn(async () => session), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}),
})
const local: PrototypeSession = { method: 'local', identity: 'founder-admin', source: 'Ordinary local account', assurance: 'Password', expiresIn: '8 hours' }
const breakGlass: PrototypeSession = { ...local, exceptionalMethod: 'BreakGlass', source: 'Local Break-glass' }

const renderBuild = async (env: Record<string, string>, policyDocument: unknown, session = local, hash = '#/overview') => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  // The live Hub binds its history to the session CSRF value (aiHub/history.ts).
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => '__Host-ok_console_csrf=' + 'a'.repeat(48))
  window.location.hash = hash
  vi.resetModules()
  const [{ default: App }, { DeploymentPolicyProvider, resolveDeploymentPolicyValue }] = await Promise.all([import('./App'), import('./deploymentPolicy')])
  render(<DeploymentPolicyProvider policy={resolveDeploymentPolicyValue(policyDocument)}><App auth={authWith(session)}/></DeploymentPolicyProvider>)
  await screen.findByRole('button', { name: /Sign out of OpenKubes Console/i })
}
const productBuild = { VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'runtime' }
const nav = () => screen.getByRole('navigation', { name: 'Primary navigation' })
const hubLink = () => within(nav()).queryByRole('link', { name: /OK AI Hub/ })

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); window.location.hash = '#/overview' })

describe('OK AI Hub discoverability (product build)', () => {
  it('lists the Hub in the primary navigation on a zero-values installation and explains that OKAI is not configured', async () => {
    const fetch = serve(async () => Response.json(scenarioList))
    await renderBuild(productBuild, policy(false), local, '#/ok-ai')
    const link = hubLink()!
    expect(link).toHaveAttribute('href', '#/ok-ai')
    expect(link).toHaveTextContent('Not configured')
    // Console 0.1.1: after Security Posture, before Evidence & Audit (the catalog stays under Extensions).
    const order = within(nav()).getAllByRole('link').map(item => item.getAttribute('href'))
    expect(order.indexOf('#/ok-ai')).toBe(order.indexOf('#/addons/security-posture') + 1)
    expect(order.indexOf('#/evidence')).toBeGreaterThan(order.indexOf('#/ok-ai')) // prototype pages sit between them only in fixture builds
    expect(await screen.findByRole('heading', { name: 'OK AI Hub', level: 1 })).toBeInTheDocument()
    expect(screen.getByText('Not configured', { selector: '.okai-hub-status' })).toBeInTheDocument()
    expect(screen.getByText(/OK AI is not enabled for this installation/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Set up OK AI (Super Admin)' })).toBeInTheDocument()
    expect(screen.getByText('okai.enabled: true')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open OK AI Settings' })).toHaveAttribute('href', '#/settings/ok-ai')
    // No live controls and no backend calls without the server policy.
    expect(screen.queryByRole('link', { name: 'Open Ask OKAI' })).not.toBeInTheDocument()
    expect(fetch.mock.calls.some(([url]) => url === SCENARIOS)).toBe(false)
  })

  it('shows the same landing for an Ask OKAI deep link while not configured', async () => {
    serve(async () => Response.json(scenarioList))
    await renderBuild(productBuild, policy(false), local, '#/ask-okai')
    expect(await screen.findByText(/OK AI is not enabled for this installation/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'OK AI Hub', level: 1 })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open Ask OKAI' })).not.toBeInTheDocument()
  })

  it('opens the live Hub when OKAI is enabled and the readiness probe answers', async () => {
    serve(async () => Response.json(scenarioList))
    await renderBuild(productBuild, policy(true), local, '#/ok-ai')
    expect(await screen.findByRole('link', { name: 'Open Ask OKAI' })).toHaveAttribute('href', '#/ask-okai')
    expect(screen.getByText('ollama · qwen2.5')).toBeInTheDocument()
    expect(hubLink()).toHaveTextContent('Investigate & verify')
    expect(screen.queryByText(/Not connected|Not configured/, { selector: '.okai-hub-status' })).not.toBeInTheDocument()
  })

  it.each([
    ['answers 503', async () => new Response(null, { status: 503 })],
    ['is unreachable', async () => { throw new TypeError('network') }],
    ['answers without scenarios', async () => Response.json({ ...scenarioList, data: { scenarios: [] } })],
  ] as [string, Reply][])('states Not connected when the enabled backend %s, and checks again on request', async (_name, reply) => {
    let current: Reply = reply
    const fetch = serve(() => current())
    await renderBuild(productBuild, policy(true), local, '#/ok-ai')
    // One quiet retry first (2 s), then Not connected.
    expect(screen.queryByText('Not connected', { selector: '.okai-hub-status' })).not.toBeInTheDocument()
    expect(await screen.findByText('Not connected', { selector: '.okai-hub-status' }, { timeout: 5000 })).toBeInTheDocument()
    expect(fetch.mock.calls.filter(([url]) => url === SCENARIOS)).toHaveLength(2)
    expect(screen.getByText(/did not answer for this session/)).toBeInTheDocument()
    expect(hubLink()).toHaveTextContent('Not connected')
    expect(screen.queryByRole('link', { name: 'Open Ask OKAI' })).not.toBeInTheDocument()
    const probes = fetch.mock.calls.filter(([url]) => url === SCENARIOS).length
    current = async () => Response.json(scenarioList)
    screen.getByRole('button', { name: 'Check again' }).click()
    expect(await screen.findByRole('link', { name: 'Open Ask OKAI' })).toBeInTheDocument()
    expect(fetch.mock.calls.filter(([url]) => url === SCENARIOS).length).toBeGreaterThan(probes)
  }, 15_000)

  it('recovers quietly when the first probe fails transiently', async () => {
    let calls = 0
    serve(async () => ++calls === 1 ? new Response(null, { status: 503 }) : Response.json(scenarioList))
    await renderBuild(productBuild, policy(true), local, '#/ok-ai')
    expect(await screen.findByRole('link', { name: 'Open Ask OKAI' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByText('Not connected', { selector: '.okai-hub-status' })).not.toBeInTheDocument()
  })

  it('states Not authorized when the enabled backend refuses this session (403), without a retry loop', async () => {
    serve(async () => new Response(null, { status: 403 }))
    await renderBuild(productBuild, policy(true), local, '#/ok-ai')
    expect(await screen.findByText('Not authorized', { selector: '.okai-hub-status' })).toBeInTheDocument()
    expect(screen.getByText(/this session may not start investigations/)).toBeInTheDocument()
    expect(hubLink()).toHaveTextContent('Not authorized')
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open Ask OKAI' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Access to investigations' })).toBeInTheDocument()
    expect(screen.queryByText(/activate a provider/)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Security Settings' })).toHaveAttribute('href', '#/settings/security')
  })

  it('offers no Hub to break-glass sessions, even with OKAI enabled', async () => {
    serve(async () => Response.json(scenarioList))
    await renderBuild(productBuild, policy(true), breakGlass, '#/ok-ai')
    expect(hubLink()).toBeNull()
    expect(await screen.findByText('Investigations are unavailable in this Console session.')).toBeInTheDocument()
  })

  it('leaves the Dev break-glass pilot build unchanged: no Extensions Hub entry', async () => {
    serve(async () => new Response(null, { status: 404 }))
    await renderBuild({ VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'breakglass' },
      { schema: 'openkubes.console.deployment-policy/v1', policy: 'observed-read-only', clusterLifecycle: false })
    expect(hubLink()).toBeNull()
  })
})
