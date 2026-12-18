import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ClusterKubeconfigDownload } from './ClusterKubeconfigDownload'

const endpoint = '/api/console/v0/clusters/cluster-dev-example/kubeconfig'
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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

it('downloads only on click and revokes the blob URL without writing to browser storage', async () => {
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
  render(<ClusterKubeconfigDownload clusterId="cluster-dev-example"/>)
  const button = await screen.findByRole('button', { name: 'Get kubeconfig' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/copy/i)).not.toBeInTheDocument()
  fireEvent.click(button)
  await screen.findByText('Kubeconfig downloaded.')
  expect(fetcher).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' }))
  expect(downloaded).toEqual({ filename: 'dev-example.kubeconfig', url: 'blob:https://console.example.test/test-download' })
  expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/yaml' }))
  await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(downloaded?.url))
  expect(setItem).not.toHaveBeenCalled()
  expect(openDb).not.toHaveBeenCalled()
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
