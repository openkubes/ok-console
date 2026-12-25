import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClusterAccess } from './ClusterAccess'

const endpoint = '/api/console/v0/clusters/cluster-dev-example/kubeconfig'
// Clusters without native access answer its availability with 404; every other request reaches the test's own mock.
const stubFetch = (inner: (...args: never[]) => unknown) => vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
  String(url).includes('native-kubeconfig') ? Promise.resolve(new Response('', { status: 404 })) : (inner as (u: string, i?: RequestInit) => unknown)(url, init)))
// Each Get Kubeconfig method is its own region; several can be available at once.
const row = (name: string) => within(screen.getByRole('region', { name }))
const secure = (value = true) => Object.defineProperty(window, 'isSecureContext', { value, configurable: true })
afterEach(() => {
  secure(false)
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
  stubFetch(fetcher)
  await act(async () => { render(<ClusterAccess clusterId="cluster-dev-example"/>) })
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${endpoint}-availability`,
    expect.objectContaining({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' }))
  expect(screen.queryByRole('button', { name: 'Download kubeconfig' })).not.toBeInTheDocument()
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
  stubFetch(fetcher)
  let downloaded: { filename: string; url: string } | undefined
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloaded = { filename: this.download, url: this.href }
  })
  const OriginalURL = URL
  const createObjectURL = vi.fn(() => 'blob:https://console.example.test/test-download')
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', Object.assign(class extends OriginalURL {}, { createObjectURL, revokeObjectURL }))
  const { unmount } = render(<ClusterAccess clusterId="cluster-dev-example"/>)
  const button = await screen.findByRole('button', { name: 'Download kubeconfig' })
  expect(fetcher).toHaveBeenCalledTimes(1)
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
  stubFetch(fetcher)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<ClusterAccess clusterId="cluster-dev-example"/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Download kubeconfig' }))
  await screen.findByText('Kubeconfig download unavailable.')
  expect(click).not.toHaveBeenCalled()
})

it('offers explicit revocation for Local credentials only (OK-261)', async () => {
  const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  const csrf = 'c'.repeat(43)
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${csrf}`)
  const fetcher = vi.fn(async (url: string) => url === `${local}-revoke` ? new Response(null, { status: 204 }) : new Response('{"available":true}'))
  stubFetch(fetcher)
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  fireEvent.click(await row('Local Gateway access').findByRole('button', { name: 'Revoke kubeconfigs' }))
  await screen.findByText('All your kubeconfigs for this cluster were revoked. Downloaded files no longer work.')
  expect(fetcher).toHaveBeenCalledWith(`${local}-revoke`, expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': csrf }, credentials: 'same-origin' }))
})

const readBlob = (blob: Blob) => new Promise<string>((resolve) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result))
  reader.readAsText(blob)
})

const localKubeconfig = (capped: () => boolean) => {
  const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${'c'.repeat(43)}`)
  const fetcher = vi.fn(async (url: string) => {
    if (url === local) return capped()
      ? new Response(JSON.stringify({ error: { code: 'CREDENTIAL_LIMIT', limit: 5 } }), { status: 409 })
      : new Response('apiVersion: v1\n', { headers: { 'Content-Type': 'application/yaml',
        'Content-Disposition': 'attachment; filename="dev-workload.kubeconfig"', 'X-Credential-Expires-At': 'never' } })
    return new Response('{"available":true}')
  })
  stubFetch(fetcher)
  return { local, fetcher }
}

it('downloads a Local kubeconfig with one click and no label or credential panel, and explains the limit (OK-262)', async () => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }))
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  let capped = false
  const { local, fetcher } = localKubeconfig(() => capped)
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  fireEvent.click(await row('Local Gateway access').findByRole('button', { name: 'Download kubeconfig' }))
  await screen.findByText('Kubeconfig downloaded. It does not expire, also after you sign out, unless you revoke it. Store it with mode 0600 (chmod 600 dev-workload.kubeconfig).')
  expect(fetcher).toHaveBeenCalledWith(local, expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': 'c'.repeat(43) } }))
  expect(fetcher).not.toHaveBeenCalledWith(`${local}-credentials`, expect.anything())
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(screen.queryByRole('group')).not.toBeInTheDocument()
  capped = true
  fireEvent.click(row('Local Gateway access').getByRole('button', { name: 'Download kubeconfig' }))
  await screen.findByText('You already have 5 active kubeconfigs for this cluster. Revoke one before getting another.')
})

it.each([true, false])('copies the kubeconfig to the clipboard (ClipboardItem %s)', async (clipboardItem) => {
  const { local, fetcher } = localKubeconfig(() => false)
  let copied: Promise<string> | undefined
  const write = vi.fn(async ([item]: { data: Record<string, Promise<Blob>> }[]) => { copied = item.data['text/plain'].then(readBlob) })
  const writeText = vi.fn(async (text: string) => { copied = Promise.resolve(text) })
  vi.stubGlobal('navigator', { clipboard: clipboardItem ? { write, writeText } : { writeText } })
  vi.stubGlobal('ClipboardItem', clipboardItem ? class { constructor(readonly data: Record<string, Promise<Blob>>) {} } : undefined)
  secure()
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  fireEvent.click(await row('Local Gateway access').findByRole('button', { name: 'Copy kubeconfig' }))
  await screen.findByText('Kubeconfig copied to the clipboard. It does not expire, also after you sign out, unless you revoke it. Clipboard history or sync may keep a copy.')
  expect(await copied).toBe('apiVersion: v1\n')
  expect(fetcher).toHaveBeenCalledWith(local, expect.objectContaining({ method: 'POST' }))
  expect(clipboardItem ? writeText : write).not.toHaveBeenCalled()
})

it('reports a failed copy without touching the clipboard', async () => {
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  vi.stubGlobal('ClipboardItem', undefined)
  stubFetch(vi.fn().mockResolvedValueOnce(new Response('{"available":true}')).mockResolvedValueOnce(new Response('denied', { status: 403 })))
  secure()
  render(<ClusterAccess clusterId="cluster-dev-example"/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Copy kubeconfig' }))
  await screen.findByText('Kubeconfig copy unavailable.')
  expect(writeText).not.toHaveBeenCalled()
})

it('shows no revoke action for federated kubeconfigs', async () => {
  stubFetch(vi.fn(async () => new Response('{"available":true}')))
  render(<ClusterAccess clusterId="cluster-dev-example"/>)
  await screen.findByRole('button', { name: 'Download kubeconfig' })
  expect(screen.queryByRole('button', { name: 'Revoke kubeconfigs' })).not.toBeInTheDocument()
})

it.each([
  { name: 'an insecure context', isSecure: false, clipboard: { writeText: vi.fn() } },
  { name: 'no clipboard API', isSecure: true, clipboard: undefined },
])('offers no Copy (and issues nothing) with $name', async ({ isSecure, clipboard }) => {
  const { fetcher } = localKubeconfig(() => false)
  vi.stubGlobal('navigator', { clipboard })
  vi.stubGlobal('ClipboardItem', undefined)
  secure(isSecure)
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  await row('Local Gateway access').findByRole('button', { name: 'Download kubeconfig' })
  expect(row('Local Gateway access').queryByRole('button', { name: 'Copy kubeconfig' })).not.toBeInTheDocument()
  expect(fetcher).not.toHaveBeenCalledWith(expect.stringMatching(/local-kubeconfig$/), expect.anything())
})

it('keeps a credential revocable when the clipboard write fails after issuance', async () => {
  const { local, fetcher } = localKubeconfig(() => false)
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
  vi.stubGlobal('ClipboardItem', undefined)
  secure()
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  fireEvent.click(await row('Local Gateway access').findByRole('button', { name: 'Copy kubeconfig' }))
  await screen.findByText('Copying to the clipboard failed after a kubeconfig was issued. Use Revoke kubeconfigs to revoke it.')
  expect(fetcher).toHaveBeenCalledWith(local, expect.objectContaining({ method: 'POST' }))
  expect(row('Local Gateway access').getByRole('button', { name: 'Revoke kubeconfigs' })).toBeEnabled()
})

describe('native Developer credentials (ADR-046 two-role access)', () => {
  const native = endpoint.replace(/kubeconfig$/, 'native-kubeconfig')
  it('prefers a provisioned native credential, issues it with CSRF and revokes it', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${'c'.repeat(43)}`)
    const fetcher = vi.fn(async (url: string) => {
      if (url === `${native}-availability`) return new Response('{"available":true,"lifetimeSeconds":28800}')
      if (url === native) return new Response('{}', { headers: { 'Content-Type': 'application/yaml',
        'Content-Disposition': 'attachment; filename="e1.kubeconfig"', 'X-Credential-Expires-At': '2026-12-22T06:00:00.000Z' } })
      if (url === `${native}-revoke`) return new Response('{"queued":1}', { status: 202 })
      return new Response('{"available":true}')
    })
    vi.stubGlobal('fetch', fetcher)
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    expect(await screen.findByText('Available. Each kubeconfig is valid for 8 h.')).toBeInTheDocument()
    fireEvent.click(await row('Native Kubernetes access').findByRole('button', { name: 'Download kubeconfig' }))
    await screen.findByText(/^Kubeconfig downloaded\. It works until .*Store it with mode 0600 \(chmod 600 e1\.kubeconfig\)\.$/)
    expect(fetcher).toHaveBeenCalledWith(native, expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': 'c'.repeat(43) } }))
    // Every model is shown with its own state; federated kubeconfigs are never revocable credentials.
    expect(await row('Federated OIDC access').findByRole('button', { name: 'Download kubeconfig' })).toBeInTheDocument()
    expect(row('Federated OIDC access').queryByRole('button', { name: 'Revoke kubeconfigs' })).not.toBeInTheDocument()
    expect(row('Local Gateway access').getByText('For Local accounts only.')).toBeInTheDocument()
    fireEvent.click(row('Native Kubernetes access').getByRole('button', { name: 'Revoke kubeconfigs' }))
    await screen.findByText(/Revocation of all your kubeconfigs for this cluster was requested\..*Your access is unchanged: you can download a new kubeconfig\./)
    expect(fetcher).toHaveBeenCalledWith(`${native}-revoke`, expect.objectContaining({ method: 'POST' }))
  })
  // Founder QA finding: the page follows the server instead of showing a stale "Available".
  it('re-checks native availability every 30 s while visible and explains a temporary state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let answer: Response | undefined = new Response('{"error":{"code":"TEMPORARILY_UNAVAILABLE","reason":"cluster-not-current"}}', { status: 503 })
    const fetcher = vi.fn(async (url: string) => url === `${native}-availability`
      ? (answer ?? new Response('{"available":true,"lifetimeSeconds":3600}')) : new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetcher)
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    expect(await row('Native Kubernetes access').findByText('Temporarily unavailable: the cluster is not reporting current data. Checking again automatically.')).toBeInTheDocument()
    answer = undefined
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(await row('Native Kubernetes access').findByText('Available. Each kubeconfig is valid for 1 h.')).toBeInTheDocument()
    expect(fetcher.mock.calls.filter(([url]) => url === `${native}-availability`)).toHaveLength(2)
  })

  it('re-checks after a failed download and after revoking, and never shows a stale "Available"', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }))
    vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${'c'.repeat(43)}`)
    let availability = new Response('{"available":true,"lifetimeSeconds":3600}')
    const fetcher = vi.fn(async (url: string) => {
      if (url === `${native}-availability`) { const value = availability; availability = new Response('{"error":{"code":"TEMPORARILY_UNAVAILABLE","reason":"issuer-starting"}}', { status: 503 }); return value }
      if (url === native) return new Response('{"error":{"code":"TEMPORARILY_UNAVAILABLE","reason":"issuer-starting"}}', { status: 503 })
      return new Response('', { status: 404 })
    })
    vi.stubGlobal('fetch', fetcher)
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    fireEvent.click(await row('Native Kubernetes access').findByRole('button', { name: 'Download kubeconfig' }))
    await screen.findByText('Kubeconfig download unavailable.')
    expect(await row('Native Kubernetes access').findByText('Temporarily unavailable: native access for this cluster is starting. Checking again automatically.')).toBeInTheDocument()
    expect(row('Native Kubernetes access').queryByRole('button', { name: 'Download kubeconfig' })).not.toBeInTheDocument()
  })

  it('re-checks after "Revoke kubeconfigs": access stays available', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue(`__Host-ok_console_csrf=${'c'.repeat(43)}`)
    const fetcher = vi.fn(async (url: string) => url === `${native}-availability` ? new Response('{"available":true,"lifetimeSeconds":3600}')
      : url === `${native}-revoke` ? new Response('{"queued":2}', { status: 202 }) : new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetcher)
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    fireEvent.click(await row('Native Kubernetes access').findByRole('button', { name: 'Revoke kubeconfigs' }))
    await screen.findByText(/Your access is unchanged/)
    await vi.waitFor(() => expect(fetcher.mock.calls.filter(([url]) => url === `${native}-availability`)).toHaveLength(2))
    expect(row('Native Kubernetes access').getByRole('button', { name: 'Download kubeconfig' })).toBeInTheDocument()
  })

  it('says when the owner enabled full cluster administration for this Super Admin', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${native}-availability`
      ? new Response('{"available":true,"lifetimeSeconds":3600,"access":"cluster-admin"}') : new Response('', { status: 404 })))
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    expect(await screen.findByText('Available. Each kubeconfig is valid for 1 h. It grants full cluster administration, enabled by the cluster owner.')).toBeInTheDocument()
  })

  it('says "Not provisioned on this cluster" without an explicit mapping and no other access', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${native}-availability`
      ? new Response('{"error":{"code":"NOT_PROVISIONED"}}', { status: 404 }) : new Response('{"available":false}')))
    render(<ClusterAccess clusterId="cluster-dev-example"/>)
    await screen.findByText('Not provisioned on this cluster. A Super Admin assigns access to you.')
    expect(await row('Federated OIDC access').findByText('Not offered for this cluster or your session.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download kubeconfig' })).not.toBeInTheDocument()
  })
})

it('states each model separately: Local Gateway starting up, Federated OIDC not offered, Native unprovisioned', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('native-kubeconfig-availability')
    ? new Response('{"error":{"code":"NOT_PROVISIONED"}}', { status: 404 })
    : url.includes('local-kubeconfig-availability') ? new Response('', { status: 503 })
      : new Response('', { status: 404 })))
  render(<ClusterAccess clusterId="cluster-dev-example" preferLocal/>)
  expect(await row('Local Gateway access').findByText('Temporarily unavailable. Try again shortly.')).toBeInTheDocument()
  expect(await row('Federated OIDC access').findByText('Not offered for this cluster or your session.')).toBeInTheDocument()
  expect(row('Native Kubernetes access').getByText(/^Not provisioned on this cluster\./)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Download kubeconfig' })).not.toBeInTheDocument()
})
