import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ClusterKubeconfigDownload } from './ClusterKubeconfigDownload'

const endpoint = '/api/console/v0/clusters/cluster-dev-example/kubeconfig'
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

it.each([
  { available: false, status: 200 },
  { available: undefined, status: 404 },
  { available: undefined, status: 200 },
  { available: 'true', status: 200 },
])('hides the download for availability %j', async ({ available, status }) => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ available }), { status }))
  vi.stubGlobal('fetch', fetcher)
  await act(async () => { render(<ClusterKubeconfigDownload clusterId="cluster-dev-example"/>) })
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${endpoint}-availability`,
    expect.objectContaining({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' }))
  expect(screen.queryByRole('button', { name: 'Get kubeconfig' })).not.toBeInTheDocument()
})

it.each(['the timeout', 'unmount'])('downloads without browser storage and revokes the blob URL on %s', async (cleanup) => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  const openDb = vi.fn()
  vi.stubGlobal('indexedDB', { open: openDb })
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response('{"available":true}'))
    .mockResolvedValueOnce(new Response('kind: Config', { headers: {
      'Content-Type': 'application/yaml', 'Content-Disposition': 'attachment; filename="dev-example.kubeconfig"',
    } }))
  vi.stubGlobal('fetch', fetcher)
  let downloaded: { filename: string; url: string } | undefined
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloaded = { filename: this.download, url: this.href }
  })
  const OriginalURL = URL
  const createObjectURL = vi.fn(() => 'blob:https://console.example.test/test-download')
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', Object.assign(class extends OriginalURL {}, { createObjectURL, revokeObjectURL }))
  const { unmount } = render(<ClusterKubeconfigDownload clusterId="cluster-dev-example"/>)
  const button = await screen.findByRole('button', { name: 'Get kubeconfig' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/copy/i)).not.toBeInTheDocument()
  vi.useFakeTimers()
  await act(async () => { fireEvent.click(button) })
  expect(screen.getByText('Kubeconfig downloaded.')).toBeInTheDocument()
  expect(fetcher).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' }))
  expect(downloaded).toEqual({ filename: 'dev-example.kubeconfig', url: 'blob:https://console.example.test/test-download' })
  expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/yaml' }))
  expect(setItem).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
  expect(openDb).not.toHaveBeenCalled()
  vi.advanceTimersByTime(59_999)
  expect(revokeObjectURL).not.toHaveBeenCalled()
  if (cleanup === 'unmount') {
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  } else {
    vi.advanceTimersByTime(1)
  }
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(downloaded?.url)
  vi.advanceTimersByTime(60_000)
  expect(revokeObjectURL).toHaveBeenCalledTimes(1)
})

it.each([
  [403, 'application/yaml', 'attachment; filename="dev-example.kubeconfig"'],
  [200, 'application/json', 'attachment; filename="dev-example.kubeconfig"'],
  [200, 'application/yaml', 'attachment; filename="../dev-example.kubeconfig"'],
] as const)('does not start a download for an invalid attachment (%s, %s, %s)', async (status, type, disposition) => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response('{"available":true}'))
    .mockResolvedValueOnce(new Response('kind: Config', { status, headers: {
      'Content-Type': type, 'Content-Disposition': disposition,
    } }))
  vi.stubGlobal('fetch', fetcher)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example"/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Get kubeconfig' }))
  await screen.findByText('Kubeconfig download unavailable.')
  expect(click).not.toHaveBeenCalled()
})

it('offers explicit revocation for Local credentials only (OK-261)', async () => {
  const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  const csrf = 'c'.repeat(43)
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${csrf}`)
  const fetcher = vi.fn(async (url: string) => url === `${local}-revoke` ? new Response(null, { status: 204 }) : new Response('{"available":true}'))
  vi.stubGlobal('fetch', fetcher)
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example" preferLocal/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke kubeconfig' }))
  await screen.findByText('All your kubeconfigs for this cluster were revoked. Downloaded files no longer work.')
  expect(fetcher).toHaveBeenCalledWith(`${local}-revoke`, expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': csrf }, credentials: 'same-origin' }))
})

it('lists the own credentials and revokes one of them, leaving the other (OK-214 S1)', async () => {
  const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  const csrf = 'c'.repeat(43)
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${csrf}`)
  const grant = (id: string, state = 'Active') => ({ grantId: id, issuedAt: '2026-12-20T10:00:00Z', expiresAt: null, state })
  let credentials = [grant('11111111-1111-4111-8111-111111111111'), grant('22222222-2222-4222-8222-222222222222')]
  const fetcher = vi.fn(async (url: string) => {
    if (url === `${local}-credentials`) return new Response(JSON.stringify({ credentials }))
    if (url === `${local}-revoke?grant=11111111-1111-4111-8111-111111111111`) {
      credentials = [grant('11111111-1111-4111-8111-111111111111', 'Revoked'), credentials[1]]
      return new Response(null, { status: 204 })
    }
    return new Response('{"available":true}')
  })
  vi.stubGlobal('fetch', fetcher)
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example" preferLocal/>)
  expect(await screen.findByText('Your kubeconfigs for this cluster · 2 active')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Revoke all kubeconfigs' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke Credential 11111111' }))
  await screen.findByText('Revoked Credential 11111111. Your other kubeconfigs still work.')
  expect(await screen.findByText('Your kubeconfigs for this cluster · 1 active')).toBeInTheDocument()
  expect(fetcher).toHaveBeenCalledWith(`${local}-revoke?grant=11111111-1111-4111-8111-111111111111`,
    expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': csrf } }))
  expect(screen.getAllByText('Never', { exact: true })).toHaveLength(2)
})

it('downloads an additional labelled kubeconfig and explains the active limit (OK-262)', async () => {
  const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${'c'.repeat(43)}`)
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }))
  let capped = false
  const fetcher = vi.fn(async (url: string) => {
    if (url === `${local}-credentials`) return new Response(JSON.stringify({ credentials: [] }))
    if (url === local) return capped
      ? new Response(JSON.stringify({ error: { code: 'CREDENTIAL_LIMIT', limit: 5 } }), { status: 409 })
      : new Response('apiVersion: v1\n', { headers: { 'Content-Type': 'application/yaml',
        'Content-Disposition': 'attachment; filename="dev-workload.kubeconfig"', 'X-Credential-Expires-At': 'never' } })
    return new Response('{"available":true}')
  })
  vi.stubGlobal('fetch', fetcher)
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example" preferLocal/>)
  const label = await screen.findByRole('textbox', { name: 'Kubeconfig label (optional)' })
  fireEvent.change(label, { target: { value: '-bad label' } })
  fireEvent.click(screen.getByRole('button', { name: 'Get kubeconfig' }))
  await screen.findByText(/Use up to 40 letters/)
  expect(fetcher).not.toHaveBeenCalledWith(local, expect.anything())
  fireEvent.change(label, { target: { value: 'laptop' } })
  fireEvent.click(screen.getByRole('button', { name: 'Get kubeconfig' }))
  await screen.findByText('Kubeconfig downloaded. It does not expire, also after you sign out, unless you revoke it. Your other kubeconfigs keep working.')
  expect(fetcher).toHaveBeenCalledWith(local, expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-Credential-Label': 'laptop' }) }))
  capped = true
  fireEvent.click(screen.getByRole('button', { name: 'Get kubeconfig' }))
  await screen.findByText('You already have 5 active kubeconfigs for this cluster. Revoke one before downloading another.')
})

it('shows no revoke action for federated kubeconfigs', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"available":true}')))
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example"/>)
  await screen.findByRole('button', { name: 'Get kubeconfig' })
  expect(screen.queryByRole('button', { name: 'Revoke kubeconfig' })).not.toBeInTheDocument()
})
