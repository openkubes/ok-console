import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { chartFromArchive, expandSubcharts, fetchExternalChart, gitInputs, InputError, readTarGz } from './inputs.mjs'

type Entry = { name: string, data?: string | Buffer, type?: string }
// A minimal ustar writer for tests: header (name, mode, size, type, checksum), body padded to 512 bytes.
function tar(entries: Entry[]) {
  const blocks: Buffer[] = []
  for (const { name, data = '', type = '0' } of entries) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const header = Buffer.alloc(512)
    header.write(name.slice(0, 100), 0)
    header.write('0000644\0', 100)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        ', 148)
    header.write(type, 156)
    header.write('ustar\0', 257)
    header.write('00', 263)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}
const digest = (data: Buffer) => `sha256:${createHash('sha256').update(data).digest('hex')}`
const chartArchive = (name = 'podinfo', extra: Entry[] = []) => tar([
  { name: `${name}/`, type: '5' }, { name: `${name}/Chart.yaml`, data: `apiVersion: v2\nname: ${name}\nversion: 1.0.0\n` },
  { name: `${name}/templates/cm.yaml`, data: 'kind: ConfigMap\n' }, ...extra])

describe('tar.gz extraction', () => {
  it('reads regular files', () => {
    const files = readTarGz(chartArchive())
    expect([...files.keys()].sort()).toEqual(['podinfo/Chart.yaml', 'podinfo/templates/cm.yaml'])
  })
  it.each([
    ['absolute path', [{ name: '/etc/passwd', data: 'x' }], 'ARCHIVE_PATH'],
    ['parent escape', [{ name: 'podinfo/../../x', data: 'x' }], 'ARCHIVE_PATH'],
    ['symlink', [{ name: 'podinfo/link', type: '2' }], 'ARCHIVE_ENTRY'],
    ['hard link', [{ name: 'podinfo/hard', type: '1' }], 'ARCHIVE_ENTRY'],
    ['device', [{ name: 'podinfo/dev', type: '3' }], 'ARCHIVE_ENTRY'],
  ])('refuses %s', (_label, entries, code) => {
    expect(() => readTarGz(tar(entries as Entry[]))).toThrow(expect.objectContaining({ code }))
  })
  it('bounds entries and expanded size', () => {
    expect(() => readTarGz(tar(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, data: 'x' }))), { maxEntries: 4 }))
      .toThrow(expect.objectContaining({ code: 'ARCHIVE_TOO_LARGE' }))
    expect(() => readTarGz(tar([{ name: 'big', data: Buffer.alloc(4096) }]), { maxBytes: 1024 })).toThrow(InputError)
  })
  it('refuses something that is not gzip', () => {
    expect(() => readTarGz(Buffer.from('plain'))).toThrow(expect.objectContaining({ code: 'ARCHIVE_INVALID' }))
  })
  it('honours PAX path records', () => {
    const long = `podinfo/${'d'.repeat(120)}/file.yaml`
    const record = ` path=${long}\n`
    const pax = `${(record.length + String(record.length + 2).length).toString()}${record}`
    expect([...readTarGz(tar([{ name: 'PaxHeader', data: pax, type: 'x' }, { name: 'short', data: 'x' }])).keys()]).toEqual([long])
  })
  it('returns the chart relative to its single top directory', () => {
    expect(Object.keys(chartFromArchive(chartArchive(), 'podinfo')).sort()).toEqual(['Chart.yaml', 'templates/cm.yaml'])
    expect(() => chartFromArchive(chartArchive('other'), 'podinfo')).toThrow(expect.objectContaining({ code: 'ARCHIVE_INVALID' }))
  })
  it('expands packaged subcharts into directories', () => {
    const files = expandSubcharts({ 'Chart.yaml': Buffer.from('x'), 'charts/redis-1.0.0.tgz': chartArchive('redis') })
    expect(Object.keys(files).sort()).toEqual(['Chart.yaml', 'charts/redis/Chart.yaml', 'charts/redis/templates/cm.yaml'])
  })
})

describe('Git inputs', () => {
  const app = { spec: { chart: { kind: 'local', path: 'apps/podinfo/chart' }, values: ['apps/podinfo/values.yaml'],
    environments: { dev: ['apps/podinfo/values-dev.yaml'], prod: ['apps/podinfo/values-prod.yaml'] } } }
  const files: Record<string, string> = { 'apps/podinfo/openkubes-app.yaml': 'x', 'apps/podinfo/values.yaml': 'a: 1\n',
    'apps/podinfo/values-dev.yaml': 'replicas: 1\n', 'apps/podinfo/values-prod.yaml': 'replicas: 2\n',
    'apps/podinfo/chart/Chart.yaml': 'apiVersion: v2\nname: podinfo\nversion: 1.0.0\n', 'apps/podinfo/chart/templates/d.yaml': 'kind: Deployment\n' }
  const snapshot = (skipped: string[] = []) => ({ commit: 'c'.repeat(40), skipped, paths: () => Object.keys(files),
    read: (path: string) => (files[path] === undefined ? null : Buffer.from(files[path])), tree: (path: string) => (path === 'apps/podinfo' ? 't'.repeat(40) : null) })
  it('binds the tree, the ordered values with digests and the chart files', () => {
    const inputs = gitInputs(snapshot(), app, 'apps/podinfo', 'prod')
    expect(inputs.tree).toBe('t'.repeat(40))
    expect(inputs.values.map((value: { path: string }) => value.path)).toEqual(['apps/podinfo/values.yaml', 'apps/podinfo/values-prod.yaml'])
    expect(inputs.values[1].digest).toBe(digest(Buffer.from('replicas: 2\n')))
    expect(Object.keys(inputs.chartFiles).sort()).toEqual(['Chart.yaml', 'templates/d.yaml'])
  })
  it('refuses an incomplete tree (links or submodules inside the app directory)', () => {
    expect(() => gitInputs(snapshot(['apps/podinfo/chart/link']), app, 'apps/podinfo', 'dev')).toThrow(expect.objectContaining({ code: 'TREE_INCOMPLETE' }))
    expect(gitInputs(snapshot(['other/link']), app, 'apps/podinfo', 'dev').tree).toBe('t'.repeat(40))
  })
  it('requires a known environment when the app defines environments', () => {
    expect(() => gitInputs(snapshot(), app, 'apps/podinfo', undefined)).toThrow(expect.objectContaining({ code: 'ENVIRONMENT_REQUIRED' }))
    expect(() => gitInputs(snapshot(), app, 'apps/podinfo', 'staging')).toThrow(expect.objectContaining({ code: 'ENVIRONMENT_UNKNOWN' }))
  })
})

describe('external charts', () => {
  const archive = chartArchive()
  const index = Buffer.from(`apiVersion: v1\nentries:\n  podinfo:\n  - version: 1.0.0\n    urls: [charts/podinfo-1.0.0.tgz]\n`)
  type Response = { status: number, headers: Record<string, string>, body: Buffer }
  const server = (routes: Record<string, Response | ((headers: Record<string, string>) => Response)>) => async (url: string, options: { headers?: Record<string, string> } = {}) => {
    const route = routes[url]
    if (!route) return { status: 404, headers: {}, body: Buffer.alloc(0) }
    return typeof route === 'function' ? route(options.headers ?? {}) : route
  }
  const ok = (body: Buffer) => ({ status: 200, headers: {}, body })
  const https = { kind: 'external', repository: 'https://charts.example.test/repo', name: 'podinfo', version: '1.0.0', digest: digest(archive) }
  it('fetches the exact version from an HTTPS repository and verifies its digest', async () => {
    const result = await fetchExternalChart(https, { get: server({ 'https://charts.example.test/repo/index.yaml': ok(index),
      'https://charts.example.test/repo/charts/podinfo-1.0.0.tgz': ok(archive) }) })
    expect(result.archiveDigest).toBe(https.digest)
    expect(Object.keys(result.files).sort()).toEqual(['Chart.yaml', 'templates/cm.yaml'])
  })
  it('stops on a wrong digest, a cross-host redirect or a cross-host index URL', async () => {
    const routes = { 'https://charts.example.test/repo/index.yaml': ok(index), 'https://charts.example.test/repo/charts/podinfo-1.0.0.tgz': ok(archive) }
    await expect(fetchExternalChart({ ...https, digest: `sha256:${'0'.repeat(64)}` }, { get: server(routes) })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    await expect(fetchExternalChart(https, { get: server({ ...routes, 'https://charts.example.test/repo/charts/podinfo-1.0.0.tgz':
      { status: 302, headers: { location: 'https://evil.example.test/podinfo.tgz' }, body: Buffer.alloc(0) } }) })).rejects.toMatchObject({ code: 'FETCH_REDIRECT' })
    const elsewhere = Buffer.from('apiVersion: v1\nentries:\n  podinfo:\n  - version: 1.0.0\n    urls: [https://evil.example.test/podinfo.tgz]\n')
    await expect(fetchExternalChart(https, { get: server({ 'https://charts.example.test/repo/index.yaml': ok(elsewhere) }) })).rejects.toMatchObject({ code: 'FETCH_REDIRECT' })
  })
  it('follows a same-host redirect', async () => {
    const result = await fetchExternalChart(https, { get: server({ 'https://charts.example.test/repo/index.yaml': ok(index),
      'https://charts.example.test/repo/charts/podinfo-1.0.0.tgz': { status: 301, headers: { location: '/blobs/podinfo.tgz' }, body: Buffer.alloc(0) },
      'https://charts.example.test/blobs/podinfo.tgz': ok(archive) }) })
    expect(result.archiveDigest).toBe(https.digest)
  })
  it('fetches an OCI chart by manifest digest and layer digest, anonymously', async () => {
    const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [{ mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip', digest: digest(archive) }] }))
    const oci = { kind: 'external', repository: 'oci://registry.example.test/charts', name: 'podinfo', version: '1.0.0', digest: digest(manifest) }
    const authed = (body: Buffer) => (headers: Record<string, string>) => headers.Authorization === 'Bearer anon' ? ok(body)
      : { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://registry.example.test/token",service="registry"' }, body: Buffer.alloc(0) }
    const get = server({
      [`https://registry.example.test/v2/charts/podinfo/manifests/${oci.digest}`]: authed(manifest),
      [`https://registry.example.test/v2/charts/podinfo/blobs/${digest(archive)}`]: authed(archive),
      'https://registry.example.test/token?service=registry&scope=repository%3Acharts%2Fpodinfo%3Apull': ok(Buffer.from('{"token":"anon"}')),
    })
    expect((await fetchExternalChart(oci, { get })).archiveDigest).toBe(digest(archive))
    await expect(fetchExternalChart({ ...oci, digest: `sha256:${'1'.repeat(64)}` }, { get })).rejects.toMatchObject({ code: 'FETCH_STATUS' })
    const elsewhere = server({ [`https://registry.example.test/v2/charts/podinfo/manifests/${oci.digest}`]:
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.other.test/token"' }, body: Buffer.alloc(0) } })
    await expect(fetchExternalChart(oci, { get: elsewhere })).rejects.toMatchObject({ code: 'FETCH_AUTH' })
  })
})
