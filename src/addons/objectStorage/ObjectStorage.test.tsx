import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { platformFixture } from '../../data/fixtures'
import { addOns } from '../registry'
import { formatBytes, formatCount, share, versionLabel, type Overview } from './model'
import ObjectStorage from './ObjectStorage'

const OBSERVED: Overview = {
  schema: 'openkubes.object-storage/v1alpha1', provider: 'RustFS', observedAt: '2026-12-30T20:00:00.000Z',
  health: { status: 'Ready' },
  server: { status: 'observed', version: '1.1.0', uptimeSeconds: 90_000, servers: { total: 1, online: 1 }, drives: { total: 1, online: 1, offline: 0 } },
  capacity: { status: 'observed', totalBytes: 100 * 2 ** 30, usedBytes: 25 * 2 ** 30, freeBytes: 75 * 2 ** 30 },
  usage: { status: 'observed', lastUpdate: '2026-12-30T19:55:00.000Z', complete: true, bucketCount: 2, objects: 1234, bytes: 3 * 2 ** 30 },
  buckets: { status: 'observed', truncated: false, unrecognized: 0, items: [
    { name: 'example-backups', sizeBytes: 3 * 2 ** 30, objects: 1233, quota: { status: 'observed', bytes: 50 * 2 ** 30, type: 'Hard' } },
    { name: 'empty-bucket', sizeBytes: 0, objects: 0, quota: { status: 'none' } },
  ] },
}

function serve(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const renderPage = (onSessionEnded = vi.fn()) => render(<ObjectStorage data={platformFixture} generation={0} onSessionEnded={onSessionEnded}/>)

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Object Storage add-on', () => {
  it('is registered as a read-only Preview add-on', () => {
    expect(addOns.find(addOn => addOn.id === 'object-storage')).toMatchObject({ name: 'Object Storage', maturity: 'Preview', requiredPermission: 'platform.read' })
  })

  it('shows health, version, capacity and buckets from the BFF', async () => {
    const fetchMock = serve(200, { data: OBSERVED })
    renderPage()
    expect(await screen.findByRole('article', { name: 'Health' })).toHaveTextContent('Ready')
    expect(screen.getByRole('article', { name: 'Version' })).toHaveTextContent('1.1.0')
    expect(screen.getByRole('article', { name: 'Capacity' })).toHaveTextContent('100 GiB')
    expect(screen.getByRole('article', { name: 'Capacity' })).toHaveTextContent('25% used')
    const table = screen.getByRole('table', { name: 'Buckets of the object storage' })
    expect(within(table).getByRole('rowheader', { name: 'example-backups' })).toBeInTheDocument()
    expect(within(table).getByText(/50 GiB \(hard\)/)).toBeInTheDocument()
    expect(within(table).getByText('No quota')).toBeInTheDocument()
    expect(screen.getByText('The RustFS management console is not exposed through OpenKubes.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/console/v0/object-storage', expect.objectContaining({ credentials: 'same-origin' }))
  })

  it('shows the RustFS build stamp as its build date and commit, never clipped (OK-293 D2)', async () => {
    // RustFS 1.1.0 as observed in the functional qualification: version is `<build time>@<commit>`.
    const stamp = '2026-12-18T21:25:00+08:00@6fcef9a75'
    serve(200, { data: { ...OBSERVED, server: { ...OBSERVED.server, version: stamp } } })
    renderPage()
    const tile = await screen.findByRole('article', { name: 'Version' })
    const figure = tile.querySelector('.addon-figure')
    expect(figure).toHaveTextContent(/^2026-12-18$/)
    expect(figure).toHaveAttribute('title', stamp)
    expect(tile).toHaveTextContent('Build 6fcef9a75 · 1 of 1 server online')
  })

  it('formats versions: build stamps split, mixed builds named, other forms shown as reported', () => {
    expect(versionLabel('2026-12-18T21:25:00+08:00@6fcef9a75')).toEqual({ figure: '2026-12-18', detail: 'Build 6fcef9a75', full: '2026-12-18T21:25:00+08:00@6fcef9a75' })
    expect(versionLabel('2027-01-02T03:04:05.123Z@0123456789abcdef0123456789abcdef01234567').detail).toBe('Build 0123456789abcdef0123456789abcdef01234567')
    expect(versionLabel('1.1.0')).toEqual({ figure: '1.1.0', detail: null, full: '1.1.0' })
    // Two servers on different builds (the BFF joins them with ", ").
    const mixed = '2026-12-18T21:25:00+08:00@6fcef9a75, 2026-12-01T10:00:00Z@abcdef1'
    expect(versionLabel(mixed)).toEqual({ figure: 'Mixed builds', detail: 'Builds 6fcef9a75 (2026-12-18), abcdef1 (2026-12-01)', full: mixed })
    expect(versionLabel('2026-12-18T21:25:00+08:00@6fcef9a75, 1.1.0')).toEqual({ figure: '2026-12-18T21:25:00+08:00@6fcef9a75, 1.1.0', detail: null, full: '2026-12-18T21:25:00+08:00@6fcef9a75, 1.1.0' })
    expect(versionLabel('2026-12-18@6fcef9a75').detail).toBeNull()
    expect(versionLabel(null)).toEqual({ figure: 'Unavailable', detail: null, full: null })
    expect(versionLabel('')).toEqual({ figure: 'Unavailable', detail: null, full: null })
  })

  it('shows unavailable data as Unavailable, never as zero', async () => {
    serve(200, { data: { ...OBSERVED, health: { status: 'Unavailable', reason: 'UNREACHABLE' },
      capacity: { status: 'unavailable', reason: 'DENIED' }, usage: { status: 'unavailable', reason: 'TIMEOUT' }, buckets: { status: 'unavailable', reason: 'TIMEOUT' } } })
    renderPage()
    const capacity = await screen.findByRole('article', { name: 'Capacity' })
    expect(capacity).toHaveTextContent('Unavailable')
    expect(capacity).toHaveTextContent('not allowed this request')
    expect(capacity).not.toHaveTextContent(/\b0 B\b/)
    expect(screen.getByRole('article', { name: 'Buckets' })).toHaveTextContent('Unavailable')
    expect(screen.getByRole('article', { name: 'Health' })).toHaveTextContent('unreachable')
    expect(screen.getByText(/Buckets are not shown/)).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('reports usage entries it does not recognize instead of hiding them silently', async () => {
    serve(200, { data: { ...OBSERVED, buckets: { ...OBSERVED.buckets, unrecognized: 2 } } })
    renderPage()
    expect(await screen.findByText(/2 usage entries were not recognized as a bucket and are not shown\./)).toBeInTheDocument()
  })

  it('warns when the usage scan is incomplete', async () => {
    serve(200, { data: { ...OBSERVED, usage: { ...OBSERVED.usage, complete: false } } })
    renderPage()
    expect(await screen.findByText('The usage scan has not completed: sizes may be incomplete.')).toBeInTheDocument()
  })

  it('explains a denial and ends the session on 401', async () => {
    serve(403, { error: { code: 'FORBIDDEN', message: 'Object storage is shared platform infrastructure.' } })
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Object storage is shared platform infrastructure.')
    cleanup()
    serve(401, { error: { code: 'UNAUTHENTICATED' } })
    const ended = vi.fn()
    renderPage(ended)
    await vi.waitFor(() => expect(ended).toHaveBeenCalled())
  })

  it('formats sizes without turning unknown into zero', () => {
    expect(formatBytes(null)).toBe('Unavailable')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1536)).toBe('1.5 KiB')
    expect(formatBytes(100 * 2 ** 30)).toBe('100 GiB')
    expect(formatBytes(10 * 2 ** 30)).toBe('10 GiB')
    expect(formatBytes(5 * 2 ** 40)).toBe('5 TiB')
    expect(formatCount(null)).toBe('Unavailable')
    expect(share(1, null)).toBeNull()
    expect(share(5, 0)).toBeNull()
  })
})
