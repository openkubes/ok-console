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
const detailOf = (namespace = 'selectable') => ({ source: { id: source.id, name: 'reference', url: source.url, defaultRef: 'main' }, resolved: { ref: 'main', commit: COMMIT, kind: 'branch' },
  refs: { tags: [], branches: [{ name: 'main', commit: COMMIT }] },
  app: { ...podinfo, install: { releaseName: 'podinfo', namespace, scope: 'Namespaced' }, requires: null, readme: null, readmeUrl: null, files: [] } })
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
type Refusal = { status: number, code: string, message: string }
const OWN_TARGETS = [{ clusterId: 'cluster-local', namespaces: ['team-a'] }]
// `uninstall` simulates the server: a confirmed uninstall (or a refusal for an already uninstalled deployment) leaves the record Uninstalled.
const mockApi = ({ lifecycle = true, state: initial = 'Deployed', install = 'selectable', targets = OWN_TARGETS, preflightRefusal = null as Refusal | null } = {}) => {
  const calls: Call[] = []
  let state = initial
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = url.replace('/api/console/v0/catalog', '')
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ method, path, body })
    const ok = (data: unknown) => ({ status: 200, data })
    const answer = path === '' ? ok({ sources: [source], apps: [podinfo], canManageSources: false })
      : path.startsWith('/apps/') ? ok(detailOf(install))
        : !lifecycle && path.startsWith('/deployments') ? { status: 404, data: null }
          : path === '/deployments/targets' ? ok({ targets })
            : path === '/deployments' ? ok({ deployments: [record(state)] })
              : path.endsWith('/history') ? ok({ deployment: record(state), events: [{ operationId: 'o1', type: 'operation_outcome', action: 'install', actor: 'Editor', commit: COMMIT,
                environment: 'dev', ref: 'main', outcome: 'succeeded', code: null, revisionBefore: null, revisionAfter: 1, observedStatus: 'deployed', remaining: [], requestedSeconds: 600, actualSeconds: 600, at: '2026-12-27T11:00:00.000Z' }] })
                : path === '/deployments/preflight' ? (preflightRefusal ? (state = 'Uninstalled', preflightRefusal) : ok(plan(String(body?.action))))
                  : path === '/deployments/confirm' ? (calls.some(call => call.body?.action === 'uninstall')
                    ? (state = 'Uninstalled', ok({ deploymentId: record(state).id, state: 'Uninstalled', outcome: 'succeeded', revision: null, remaining: [] }))
                    : ok({ deploymentId: record(state).id, state: 'Deployed', outcome: 'succeeded', revision: 1, remaining: [] }))
                    : path.endsWith('/recheck') ? ok({ deploymentId: record(state).id, state: 'Deployed', match: 'target', reason: null, remaining: [] })
                      : { status: 404, data: null }
    const error = 'code' in answer ? { code: answer.code, message: answer.message } : { code: 'NOT_FOUND', message: 'Unknown.' }
    return new Response(JSON.stringify(answer.status === 200 && 'data' in answer ? { data: answer.data } : { error }), { status: answer.status, headers: { 'Content-Type': 'application/json' } })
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

  it('#374: after an uninstall the result, status and history stay and the uninstall controls are gone, without a reload', async () => {
    const calls = mockApi()
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Deployments' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open podinfo' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall…' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview uninstall' }))
    fireEvent.change(await within(dialog).findByLabelText(/to confirm/), { target: { value: 'podinfo' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall podinfo' }))
    expect(await within(dialog).findByText(/Done\./)).toBeTruthy()
    await waitFor(() => expect(within(dialog).getAllByText('Uninstalled').length).toBeGreaterThan(1))
    for (const name of ['Preview uninstall', 'Uninstall…', 'Upgrade…', 'Back to history']) expect(within(dialog).queryByRole('button', { name })).toBeNull()
    expect(within(dialog).getByText(/operation outcome/)).toBeTruthy()
    expect(calls.filter(call => call.path === '/deployments/preflight')).toHaveLength(1)
    expect(calls.filter(call => call.path === '/deployments/confirm')).toHaveLength(1)
  })

  it('#374: a stale preview refused with the terminal state shows the real state and reads the deployment again', async () => {
    const calls = mockApi({ preflightRefusal: { status: 409, code: 'CATALOG_RELEASE_UNINSTALLED', message: 'This deployment is already uninstalled. Nothing was changed.' } })
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Deployments' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open podinfo' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall…' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview uninstall' }))
    expect(await within(dialog).findByText('This deployment is already uninstalled. Nothing was changed.')).toBeTruthy()
    expect(within(dialog).queryByText(/Another operation is running/)).toBeNull()
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Uninstall…' })).toBeNull())
    expect(within(dialog).queryByRole('button', { name: 'Preview uninstall' })).toBeNull()
    expect(calls.filter(call => call.method === 'GET' && call.path === '/deployments').length).toBeGreaterThan(1)
  })

  it('preselects an app\'s fixed namespace only where it is an own target, also after a cluster change; otherwise the preview is blocked and explained', async () => {
    const calls = mockApi({ install: 'team-b', targets: [{ clusterId: 'cluster-local', namespaces: ['team-a'] }, { clusterId: 'cluster-two', namespaces: ['team-c', 'team-b'] }] })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    const cluster = await within(dialog).findByLabelText('Cluster') as HTMLSelectElement
    const namespace = within(dialog).getByLabelText('Namespace') as HTMLSelectElement
    expect(cluster.value).toBe('cluster-two')
    expect([...namespace.options].map(option => option.value)).toEqual(['team-b'])
    fireEvent.change(cluster, { target: { value: 'cluster-local' } })
    expect(within(dialog).getByText(/installs only into namespace/)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Preview install' })).toBeDisabled()
    expect(namespace.options).toHaveLength(0)
    fireEvent.change(cluster, { target: { value: 'cluster-two' } })
    expect(within(dialog).queryByText(/installs only into namespace/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview install' }))
    await waitFor(() => expect(calls.find(call => call.path === '/deployments/preflight')?.body).toMatchObject({ clusterId: 'cluster-two', namespace: 'team-b' }))
  })

  it('a delayed preview stays with its target: selectors are locked while checking, and a late answer for an earlier selection never becomes confirmable', async () => {
    mockApi({ install: 'team-a', targets: [{ clusterId: 'cluster-local', namespaces: ['team-a'] }, { clusterId: 'cluster-two', namespaces: ['team-b'] }] })
    const original = globalThis.fetch
    let release!: () => void
    const pause = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => { if (String(args[0]).endsWith('/preflight')) await pause; return original(...args) })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    const cluster = await within(dialog).findByLabelText('Cluster') as HTMLSelectElement
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview install' }))
    expect(cluster).toBeDisabled()
    expect(within(dialog).getByLabelText('Namespace')).toBeDisabled()
    // Even if a change got through (for example a programmatic one), the answer for cluster-local is dropped.
    cluster.disabled = false
    fireEvent.change(cluster, { target: { value: 'cluster-two' } })
    release()
    await waitFor(() => expect(within(dialog).queryByText('Checking…')).toBeNull())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cluster.value).toBe('cluster-two')
    expect(within(dialog).queryByRole('button', { name: 'Install podinfo' })).toBeNull()
    expect(within(dialog).getByText(/installs only into namespace/)).toBeTruthy()
  })

  it('a preview is discarded when the target changes after it was shown', async () => {
    mockApi({ targets: [{ clusterId: 'cluster-local', namespaces: ['team-a', 'team-c'] }] })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Preview install' }))
    expect(await within(dialog).findByRole('button', { name: 'Install podinfo' })).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('Namespace'), { target: { value: 'team-c' } })
    expect(within(dialog).queryByRole('button', { name: 'Install podinfo' })).toBeNull()
  })

  it('keeps freely selectable namespaces for apps without a fixed namespace', async () => {
    mockApi({ targets: [{ clusterId: 'cluster-local', namespaces: ['team-a', 'team-c'] }] })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View podinfo' }))
    const dialog = await screen.findByRole('dialog')
    const namespace = await within(dialog).findByLabelText('Namespace') as HTMLSelectElement
    expect([...namespace.options].map(option => option.value)).toEqual(['team-a', 'team-c'])
    expect(within(dialog).queryByText(/installs only into namespace/)).toBeNull()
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
