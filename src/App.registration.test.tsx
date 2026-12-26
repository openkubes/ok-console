import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleAuthClient } from './auth/authClient'
import type { PrototypeSession } from './auth/AuthEntry'

// Console v0.1.1: Register Existing Cluster stays discoverable on a zero-values installation (registration.enabled=false)
// for sessions the server authorizes to register; it opens setup steps instead of a registration that cannot work.
vi.mock('./data/consoleData', async (importOriginal) => {
  const original = await importOriginal<typeof import('./data/consoleData')>()
  return { ...original, consoleDataMode: 'fixture', consoleData: original.createConsoleData('fixture') }
})

const ENROLLMENT = '/api/console/v0/enrollment'
const policy = { schema: 'openkubes.console.deployment-policy/v1', policy: 'default', clusterLifecycle: true }
const serve = (enrollment: () => Response) => {
  const fetch = vi.fn(async (url: string) => url === ENROLLMENT ? enrollment() : new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
const session: PrototypeSession = { method: 'local', identity: 'founder-admin', source: 'Ordinary local account', assurance: 'Password', expiresIn: '8 hours' }
const authFor = (current: PrototypeSession): ConsoleAuthClient => ({ mode: 'local', restoreSession: vi.fn(async () => current), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}) })
const renderBuild = async (env: Record<string, string>, hash: string, policyDocument: unknown = policy, current = session) => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  window.location.hash = hash
  vi.resetModules()
  const [{ default: App }, { DeploymentPolicyProvider, resolveDeploymentPolicyValue }] = await Promise.all([import('./App'), import('./deploymentPolicy')])
  render(<DeploymentPolicyProvider policy={resolveDeploymentPolicyValue(policyDocument)}><App auth={authFor(current)}/></DeploymentPolicyProvider>)
  await screen.findByRole('button', { name: /Sign out of OpenKubes Console/i })
}
const productBuild = { VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'runtime' }

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); window.location.hash = '#/overview' })

describe('Register Existing Cluster without the enrollment service (product build)', () => {
  it('shows the button to an authorized session and opens the setup steps', async () => {
    serve(() => Response.json({ configured: false }))
    await renderBuild(productBuild, '#/clusters')
    const button = await screen.findByRole('link', { name: 'Register Existing Cluster' }, { timeout: 3000 })
    expect(button).toHaveAttribute('href', '#/register')
    expect(button).toHaveClass('primary-button')
    window.location.hash = '#/register'
    expect(await screen.findByRole('heading', { name: 'Set up registration (Super Admin)' })).toBeInTheDocument()
    expect(screen.getByText('Not configured', { selector: '.ownership-badge' })).toBeInTheDocument()
    expect(screen.getByText(/registration:\s+enabled: true/)).toBeInTheDocument()
    const steps = screen.getByRole('list', { name: 'Registration steps' })
    expect(within(steps).getAllByRole('listitem').map(item => item.textContent)).toEqual(['1Connect', '2Install', '3Verify'])
    // No enrollment is started and no Connect form exists.
    expect(screen.queryByRole('button', { name: /Create enrollment|Connect/ })).not.toBeInTheDocument()
  })

  it('offers nothing to sessions the server does not authorize to register', async () => {
    serve(() => new Response(null, { status: 403 }))
    await renderBuild(productBuild, '#/clusters')
    await screen.findByRole('heading', { name: 'Clusters', level: 1 })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(screen.queryByRole('link', { name: /Register Existing Cluster/ })).not.toBeInTheDocument()
    window.location.hash = '#/register'
    expect(await screen.findByText('Cluster registration is not configured in this installation')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Set up registration (Super Admin)' })).not.toBeInTheDocument()
  })

  it('does not ask for a break-glass session', async () => {
    const fetch = serve(() => Response.json({ configured: false }))
    await renderBuild(productBuild, '#/clusters', policy, { ...session, exceptionalMethod: 'BreakGlass', source: 'Local Break-glass' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(fetch.mock.calls.some(([url]) => url === ENROLLMENT)).toBe(false)
    expect(screen.queryByRole('link', { name: /Register Existing Cluster/ })).not.toBeInTheDocument()
  })

  it('leaves the Dev break-glass pilot build unchanged: it does not ask', async () => {
    const fetch = serve(() => Response.json({ configured: false }))
    await renderBuild({ VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'breakglass' }, '#/clusters',
      { schema: 'openkubes.console.deployment-policy/v1', policy: 'observed-read-only', clusterLifecycle: false })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(fetch.mock.calls.some(([url]) => url === ENROLLMENT)).toBe(false)
    expect(screen.queryByRole('link', { name: /Register Existing Cluster/ })).not.toBeInTheDocument()
  })
})
