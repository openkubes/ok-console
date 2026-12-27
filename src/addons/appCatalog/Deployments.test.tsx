import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { platformFixture } from '../../data/fixtures'
import AppCatalog from './AppCatalog'

// App Catalog M2 UI: preview before confirm, no values input, typed name for upgrade/uninstall, re-check for NeedsAttention,
// and read-only (M1) where the installation has no lifecycle.
const COMMIT = 'a'.repeat(40)
const DIGEST = `sha256:${'c'.repeat(64)}`
const source = { id: '11111111-1111-4111-8111-111111111111', name: 'reference', url: 'https://git.example.test/catalog.git', defaultRef: 'main',
  commit: COMMIT, refKind: 'branch', appCount: 1, invalidCount: 0, truncated: false, problem: null }
const podinfo = { name: 'podinfo', title: 'podinfo', description: 'Demo.', categories: [], valid: true, problems: [],
  chart: { kind: 'external', repository: 'https://charts.example.test', name: 'podinfo', version: '6.7.0', digest: DIGEST }, environments: ['dev'], sourceId: source.id, sourceName: 'reference', commit: COMMIT }
const detail = { source: { id: source.id, name: 'reference', url: source.url, defaultRef: 'main' }, resolved: { ref: 'main', commit: COMMIT, kind: 'branch' },
  refs: { tags: [], branches: [{ name: 'main', commit: COMMIT }] },
  app: { ...podinfo, install: { releaseName: 'podinfo', namespace: 'selectable', scope: 'Namespaced' }, requires: null, readme: null, readmeUrl: null, files: [] } }
const identity = { group: 'apps', kind: 'Deployment', namespace: 'team-a', name: 'podinfo' }
const plan = (action: string) => ({ planId: 'f'.repeat(32), expiresAt: '2026-12-27T12:10:00.000Z', action, release: 'podinfo', namespace: 'team-a', clusterId: 'cluster-local',
  commit: COMMIT, tree: 'e'.repeat(40), chartDigest: DIGEST, chart: { name: 'podinfo', version: '6.7.0', appVersion: '6.7.0' }, environment: 'dev',
  values: [{ path: 'apps/podinfo/values.yaml', digest: `sha256:${'1'.repeat(64)}` }], confirmedChartDigest: `sha256:${'2'.repeat(64)}`, objectSetDigest: `sha256:${'3'.repeat(64)}`,
  revision: action === 'install' ? null : 2, kubernetesVersion: 'v1.35.0', removedTestHooks: 1,
  preview: [{ identity, apiVersion: 'apps/v1', change: action === 'install' ? 'create' : action === 'uninstall' ? 'delete' : 'change',
    fields: action === 'upgrade' ? [{ path: 'spec.replicas', before: 1, after: 2 }] : [] }] })
const record = (state: string) => ({ id: '22222222-2222-4222-8222-222222222222', clusterId: 'cluster-local', namespace: 'team-a', release: 'podinfo', sourceId: source.id,
  app: 'podinfo', environment: 'dev', commit: COMMIT, tree: null, chartDigest: DIGEST, values: [], confirmedChartDigest: null, objectSetDigest: null, revision: 2,
  objects: [{ identity, uid: '9'.repeat(36) }], state, createdAt: '2026-12-27T11:00:00.000Z', changedAt: '2026-12-27T11:00:00.000Z' })

type Call = { method: string, path: string, body: Record<string, unknown> | null }
const mockApi = ({ lifecycle = true, state = 'Deployed' } = {}) => {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = url.replace('/api/console/v0/catalog', '')
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ method, path, body })
    const ok = (data: unknown) => ({ status: 200, data })
    const answer = path === '' ? ok({ sources: [source], apps: [podinfo], canManageSources: false })
      : path.startsWith('/apps/') ? ok(detail)
        : !lifecycle && path.startsWith('/deployments') ? { status: 404, data: null }
          : path === '/deployments/targets' ? ok({ targets: [{ clusterId: 'cluster-local', namespaces: ['team-a'] }] })
            : path === '/deployments' ? ok({ deployments: [record(state)] })
              : path.endsWith('/history') ? ok({ deployment: record(state), events: [{ operationId: 'o1', type: 'operation_outcome', action: 'install', actor: 'Editor', commit: COMMIT,
                environment: 'dev', ref: 'main', outcome: 'succeeded', code: null, revisionBefore: null, revisionAfter: 1, observedStatus: 'deployed', remaining: [], requestedSeconds: 600, actualSeconds: 600, at: '2026-12-27T11:00:00.000Z' }] })
                : path === '/deployments/preflight' ? ok(plan(String(body?.action)))
                  : path === '/deployments/confirm' ? ok({ deploymentId: record(state).id, state: 'Deployed', outcome: 'succeeded', revision: 1, remaining: [] })
                    : path.endsWith('/recheck') ? ok({ deploymentId: record(state).id, state: 'Deployed', match: 'target', reason: null, remaining: [] })
                      : { status: 404, data: null }
    return new Response(JSON.stringify(answer.status === 200 ? { data: answer.data } : { error: { code: 'NOT_FOUND', message: 'Unknown.' } }), { status: answer.status, headers: { 'Content-Type': 'application/json' } })
  }))
  return calls
}
const renderPage = () => render(<AppCatalog data={platformFixture} generation={1} onSessionEnded={vi.fn()}/>)
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('App Catalog M2', () => {
  it('previews an install, shows pinned inputs and digests, and confirms exactly that preview; there is no values input', async () => {
    const calls = mockApi()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Configuration comes from Git only. To change it, change Git.')).toBeTruthy()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Preview install' }))
    expect(await within(dialog).findByText(/1 create · 1 test hook\(s\) removed, never run/)).toBeTruthy()
    expect(within(dialog).getByText('v1.35.0')).toBeTruthy()
    expect(within(dialog).getByText(`sha256:${'2'.repeat(64)}`)).toBeTruthy()
    expect(within(dialog).queryByRole('textbox')).toBeNull()
    expect(calls.find(call => call.path === '/deployments/preflight')?.body).toEqual({ action: 'install', clusterId: 'cluster-local', namespace: 'team-a',
      sourceId: source.id, app: 'podinfo', ref: 'main', environment: 'dev' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install podinfo' }))
    expect(await within(dialog).findByText(/Done \(revision 1\)/)).toBeTruthy()
    expect(calls.find(call => call.path === '/deployments/confirm')?.body).toEqual({ planId: 'f'.repeat(32) })
  })

  it('lists deployments; upgrade shows a field diff and needs the typed release name', async () => {
    const calls = mockApi()
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Deployments' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open podinfo' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/operation outcome/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upgrade…' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview upgrade' }))
    expect(await within(dialog).findByText('spec.replicas')).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: 'Upgrade podinfo' })
    expect(confirm).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: 'podinfo' } })
    expect(confirm).not.toBeDisabled()
    fireEvent.click(confirm)
    await waitFor(() => expect(calls.find(call => call.path === '/deployments/confirm')?.body).toEqual({ planId: 'f'.repeat(32), typedName: 'podinfo' }))
  })

  it('offers only re-check for NeedsAttention', async () => {
    const calls = mockApi({ state: 'NeedsAttention' })
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Deployments' }))
    expect(await screen.findByText('Needs attention')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open podinfo' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('button', { name: 'Upgrade…' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Uninstall…' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Re-check' }))
    await waitFor(() => expect(calls.some(call => call.method === 'POST' && call.path.endsWith('/recheck'))).toBe(true))
  })

  it('stays read-only without lifecycle: no Deployments tab, no deploy panel', async () => {
    mockApi({ lifecycle: false })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Read-only. To change configuration, change Git.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Preview install' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Deployments' })).toBeNull()
  })
})
