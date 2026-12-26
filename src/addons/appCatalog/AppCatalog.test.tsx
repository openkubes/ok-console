import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { platformFixture } from '../../data/fixtures'
import { addOns } from '../registry'
import AppCatalog from './AppCatalog'

const COMMIT = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const DIGEST = `sha256:${'c'.repeat(64)}`
const source = { id: '11111111-1111-4111-8111-111111111111', name: 'reference', url: 'https://github.com/example/catalog.git', defaultRef: 'main',
  commit: COMMIT, refKind: 'branch', appCount: 2, invalidCount: 1, truncated: false, problem: null }
const argo = { name: 'argo-cd', title: 'Argo CD', description: 'GitOps continuous delivery.', categories: ['gitops'], valid: true, problems: [],
  chart: { kind: 'external', repository: 'https://argoproj.github.io/argo-helm', name: 'argo-cd', version: '10.20.14', digest: DIGEST },
  environments: ['dev'], sourceId: source.id, sourceName: 'reference', commit: COMMIT }
const broken = { name: 'broken', title: 'broken', description: '', categories: [], valid: false, problems: ['spec.chart: external charts need a digest.'],
  chart: null, environments: [], sourceId: source.id, sourceName: 'reference', commit: COMMIT }
const detail = (commit: string, ref: string) => ({
  source: { id: source.id, name: 'reference', url: source.url, defaultRef: 'main' },
  resolved: { ref, commit, kind: ref === 'main' ? 'branch' : 'tag' },
  refs: { tags: [{ name: 'v1', commit: OLD }], branches: [{ name: 'main', commit: COMMIT }] },
  app: { ...argo, install: { releaseName: 'argo-cd', namespace: 'argocd', scope: 'Cluster' }, requires: { kubernetes: '>=1.30' }, readme: '# Argo CD\n', readmeUrl: null,
    files: [{ path: 'apps/argo-cd/values.yaml', roles: ['values'], content: `replicas: ${commit === OLD ? 1 : 2}\n`, digest: `sha256:${'d'.repeat(64)}`, webUrl: `https://github.com/example/catalog/blob/${commit}/apps/argo-cd/values.yaml` }] },
})

type Call = { url: string, init?: RequestInit }
const mockApi = (canManageSources: boolean, overrides: Record<string, (call: Call) => { status: number, body: unknown }> = {}) => {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    const path = url.replace('/api/console/v0/catalog', '')
    const method = init?.method ?? 'GET'
    const handler = overrides[`${method} ${path}`]
    const { status, body } = handler ? handler({ url, init })
      : path === '' ? { status: 200, body: { data: { sources: [source], apps: [argo, broken], canManageSources } } }
        : path.startsWith('/apps/') ? { status: 200, body: { data: path.endsWith('ref=v1') ? detail(OLD, 'v1') : detail(COMMIT, 'main') } }
          : path === '/sources' ? { status: 200, body: { data: { sources: [{ id: source.id, name: 'reference', url: source.url, defaultRef: 'main', username: 'git',
            credentialConfigured: true, caConfigured: false, revision: '22222222-2222-4222-8222-222222222222', changedAt: '2026-12-26T00:00:00.000Z' }] } } }
            : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Unknown.' } } }
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }))
  return calls
}
const renderPage = () => render(<AppCatalog data={platformFixture} generation={1} onSessionEnded={vi.fn()}/>)

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('App Catalog add-on', () => {
  it('is a registered read-only add-on guarded by platform.read', () => {
    expect(addOns.find(addOn => addOn.id === 'app-catalog')).toMatchObject({ requiredPermission: 'platform.read', maturity: 'Preview' })
  })

  it('shows apps with their source commit, flags invalid metadata and hides Sources from readers', async () => {
    mockApi(false)
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Argo CD' })).toBeTruthy()
    expect(screen.getByText('argo-cd 10.20.14')).toBeTruthy()
    expect(screen.getByText('Invalid metadata')).toBeTruthy()
    expect(screen.getByText('spec.chart: external charts need a digest.')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Sources' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'gitops' } })
    expect(screen.queryByRole('heading', { name: 'broken' })).toBeNull()
  })

  it('opens an app read-only at its commit and re-reads it at a chosen tag', async () => {
    const calls = mockApi(false)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'View Argo CD' }))
    const dialog = await screen.findByRole('dialog', { name: 'Argo CD' })
    expect(await within(dialog).findByText(COMMIT)).toBeTruthy()
    expect(within(dialog).getByText(DIGEST)).toBeTruthy()
    expect(within(dialog).getByText('Read-only. To change configuration, change Git.')).toBeTruthy()
    expect(within(dialog).getByText('replicas: 2')).toBeTruthy()
    expect(within(dialog).queryByRole('textbox')).toBeNull()
    fireEvent.change(within(dialog).getByLabelText(/Revision/), { target: { value: 'v1' } })
    expect(await within(dialog).findByText(OLD)).toBeTruthy()
    expect(within(dialog).getByText('replicas: 1')).toBeTruthy()
    expect(calls.some(call => call.url.endsWith(`/apps/${source.id}/argo-cd?ref=v1`))).toBe(true)
    expect(calls.every(call => (call.init?.method ?? 'GET') === 'GET')).toBe(true)
  })

  it('lets a Super Admin add a source with a write-only token and the CSRF header', async () => {
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => `__Host-ok_console_csrf=${'t'.repeat(43)}`)
    const calls = mockApi(true, { 'POST /sources': () => ({ status: 201, body: { data: { source: {}, test: { commit: COMMIT, appCount: 2 } } } }) })
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Sources' }))
    expect(await screen.findByText('Token configured')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    const form = screen.getByRole('form', { name: 'Add a source' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'platform' } })
    fireEvent.change(within(form).getByLabelText('Repository URL (HTTPS)'), { target: { value: 'https://git.example.com/platform/catalog.git' } })
    const token = within(form).getByLabelText(/^Read token/) as HTMLInputElement
    expect(token.type).toBe('password')
    fireEvent.change(token, { target: { value: 'read-only-value' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Test and save' }))
    expect(await screen.findByText(/platform: tested at commit aaaaaaaaaaaa with 2 apps, and saved\./)).toBeTruthy()
    const post = calls.find(call => call.init?.method === 'POST')!
    expect(JSON.parse(String(post.init!.body))).toEqual({ name: 'platform', url: 'https://git.example.com/platform/catalog.git', defaultRef: 'main', credential: 'read-only-value' })
    expect((post.init!.headers as Record<string, string>)['X-CSRF-Token']).toBe('t'.repeat(43))
    expect(screen.queryByDisplayValue('read-only-value')).toBeNull()
  })

  it('shows field problems returned by the BFF', async () => {
    mockApi(true, { 'POST /sources': () => ({ status: 400, body: { error: { code: 'VALIDATION_FAILED', message: 'Check the highlighted fields.',
      details: [{ field: 'url', reason: 'Use an https:// URL.' }] } } }) })
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: 'Sources' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add source' }))
    const form = screen.getByRole('form', { name: 'Add a source' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'x' } })
    fireEvent.change(within(form).getByLabelText('Repository URL (HTTPS)'), { target: { value: 'http://insecure' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Test and save' }))
    expect(await within(form).findByText('Use an https:// URL.')).toBeTruthy()
    await waitFor(() => expect(within(form).getByText('Check the highlighted fields.')).toBeTruthy())
  })
})
