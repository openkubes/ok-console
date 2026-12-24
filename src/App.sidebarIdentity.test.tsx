import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleAuthClient } from './auth/authClient'
import type { PrototypeSession } from './auth/AuthEntry'

// The sidebar names the session method. Ask OKAI availability must not change it.
// Platform data comes from fixtures; only the build flags and the session vary.
vi.mock('./data/consoleData', async (importOriginal) => {
  const original = await importOriginal<typeof import('./data/consoleData')>()
  return { ...original, consoleDataMode: 'fixture', consoleData: original.createConsoleData('fixture') }
})

const policyDocument = (liveWorkloadPilot: boolean) => ({
  schema: 'openkubes.console.deployment-policy/v1', policy: 'observed-read-only', clusterLifecycle: false,
  ...(liveWorkloadPilot ? { liveWorkloadPilot: true } : {}),
})
const fixturePolicyDocument = { schema: 'openkubes.console.deployment-policy/v1', policy: 'fixture-read-only', clusterLifecycle: false }

const serveScenarios = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/console/v0/investigations/scenarios'
  ? Response.json({ kind: 'InvestigationScenarioList', data: { scenarios: [{ id: 'live-1', evidenceMode: 'live' }] } })
  : new Response(null, { status: 404 })))

const authWith = (mode: ConsoleAuthClient['mode'], session: PrototypeSession): ConsoleAuthClient => ({
  mode, restoreSession: vi.fn(async () => session), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(async () => {}),
})
const oidcSession: PrototypeSession = { method: 'oidc', identity: 'Live Operator', source: 'provider-1', assurance: 'Federated · MFA', expiresIn: 'Until 10:00' }

// Module-level build flags are read at import, so each case loads a fresh App.
const renderBuild = async (env: Record<string, string>, policy: unknown, auth: ConsoleAuthClient) => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  vi.resetModules()
  const [{ default: App }, { DeploymentPolicyProvider, resolveDeploymentPolicyValue }] = await Promise.all([import('./App'), import('./deploymentPolicy')])
  render(<DeploymentPolicyProvider policy={resolveDeploymentPolicyValue(policy)}><App auth={auth}/></DeploymentPolicyProvider>)
  await screen.findByRole('button', { name: /Sign out of OpenKubes Console/i })
}
const liveOkaiBuild = { VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'breakglass' }

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); window.location.hash = '#/overview' })

describe('sidebar session identity', () => {
  it('labels a live OIDC operator as federated while Ask OKAI is enabled', async () => {
    serveScenarios()
    await renderBuild(liveOkaiBuild, policyDocument(true), authWith('breakglass', oidcSession))
    expect(await screen.findByRole('link', { name: /OK AI/ })).toBeInTheDocument()
    expect(screen.getByText('Federated identity')).toBeInTheDocument()
    expect(screen.queryByText('Fixture identity')).not.toBeInTheDocument()
  })

  it('labels a live OIDC operator as federated while Ask OKAI is disabled', async () => {
    serveScenarios()
    await renderBuild(liveOkaiBuild, policyDocument(false), authWith('breakglass', oidcSession))
    expect(screen.queryByRole('link', { name: /OK AI/ })).not.toBeInTheDocument()
    expect(screen.getByText('Federated identity')).toBeInTheDocument()
  })

  it.each([
    ['ordinary Local', undefined, 'Local session'],
    ['Bootstrap', 'Bootstrap', 'Bootstrap session'],
    ['BreakGlass', 'BreakGlass', 'Break-glass session'],
  ] as const)('shows the actual %s method in the live OKAI build', async (_name, exceptionalMethod, label) => {
    serveScenarios()
    const session: PrototypeSession = { method: 'local', ...(exceptionalMethod ? { exceptionalMethod } : {}), identity: 'Recovery Admin', source: 'local account', assurance: 'Password', expiresIn: 'Until 10:00' }
    await renderBuild(liveOkaiBuild, policyDocument(true), authWith('breakglass', session))
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('labels the OIDC identity of the explicit fixture build as a fixture identity', async () => {
    serveScenarios()
    await renderBuild({ MODE: 'okai-fixture' }, fixturePolicyDocument, authWith('oidc', oidcSession))
    expect(screen.getByText('Fixture identity')).toBeInTheDocument()
    expect(screen.queryByText('Federated identity')).not.toBeInTheDocument()
  })
})
