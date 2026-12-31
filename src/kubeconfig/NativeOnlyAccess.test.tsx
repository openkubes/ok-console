import { act, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NativeOnlyAccess } from './NativeOnlyAccess'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('UAM-3a D1: lists one Native Kubernetes access panel per own cluster and nothing else', async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/console/v0/native-access/mine') return new Response(JSON.stringify({ clusters: [
      { clusterId: 'cluster-pull-a', clusterName: 'pull-a' }, { clusterId: 'cluster-push-b', clusterName: 'push-b' }] }), { status: 200 })
    if (url.endsWith('/native-kubeconfig-availability')) return new Response(JSON.stringify({ available: true, lifetimeSeconds: 3600 }), { status: 200 })
    return new Response('', { status: 404 })
  })
  vi.stubGlobal('fetch', fetcher)
  await act(async () => { render(<NativeOnlyAccess/>) })
  const section = await screen.findByRole('region', { name: 'Your Kubernetes access' })
  expect(within(section).getByText(/Native Kubernetes access on 2 clusters/)).toBeInTheDocument()
  for (const name of ['pull-a', 'push-b']) {
    const panel = within(section).getByRole('region', { name })
    expect(within(panel).getAllByRole('button', { name: 'Download kubeconfig' })).toHaveLength(1)
  }
  // Only the native method is checked: no Console kubeconfig or Local Gateway requests.
  const urls = fetcher.mock.calls.map(([url]) => url)
  expect(urls.filter(url => url !== '/api/console/v0/native-access/mine').every(url => url.includes('/native-kubeconfig'))).toBe(true)
})

it('renders nothing without Native Access or on an older server', async () => {
  for (const response of [new Response(JSON.stringify({ clusters: [] }), { status: 200 }), new Response('', { status: 404 })]) {
    vi.stubGlobal('fetch', vi.fn(async () => response))
    const { container, unmount } = render(<NativeOnlyAccess/>)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    unmount()
  }
})
