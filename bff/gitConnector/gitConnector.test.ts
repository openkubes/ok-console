// @vitest-environment node
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createGitConnector, GitError } from './connector.mjs'
import { applyDelta, objectId, readPack } from './pack.mjs'
import { blockedAddress, createSmartHttpTransport, parseSourceUrl, pktLine, pktLines } from './smartHttp.mjs'
import { createRepository, startGitServer } from './testGitServer.mjs'
import { appDetail, discoverApps } from '../appCatalog/discovery.mjs'

const reference = new URL('../../examples/app-catalog-reference/', import.meta.url).pathname
const referenceFiles = (dir = reference): Record<string, string> => Object.fromEntries(readdirSync(dir).flatMap(name => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? Object.entries(referenceFiles(path)) : [[relative(reference, path), readFileSync(path, 'utf8')]]
}))

const big = 'x'.repeat(5000)
let server: Awaited<ReturnType<typeof startGitServer>>
let commits: string[]
let privateCommit: string
const transport = createSmartHttpTransport({ allowHttp: true, allowLoopback: true })
const source = (name: string, extra = {}) => ({ id: name, url: server.url(name), username: 'git', credential: null, ca: null, ...extra })

beforeAll(async () => {
  server = await startGitServer()
  commits = createRepository(server.root, 'catalog', [
    { files: { ...referenceFiles(), 'docs/big-a.txt': `${big}a`, 'docs/big-b.txt': `${big}b` }, tag: 'v1.0.0' },
    { files: {
      'apps/argo-cd/values-dev.yaml': 'controller:\n  replicas: 2\n',
      'apps/broken/openkubes-app.yaml': 'apiVersion: catalog.openkubes.io/v0alpha1\nkind: App\nmetadata:\n  name: broken\nspec:\n  chart:\n    external:\n      repository: https://charts.example.invalid\n      name: broken\n      version: 1.0.0\n  install:\n    releaseName: broken\n    namespace: broken\n    scope: Namespaced\n',
      'apps/yaml-alias/openkubes-app.yaml': 'apiVersion: &v catalog.openkubes.io/v0alpha1\n',
    } },
  ])
  privateCommit = createRepository(server.root, 'private', [{ files: { 'README.md': 'private' } }])[0]
})
afterAll(async () => { await server?.close() })

describe('Git Connector over smart HTTP v2', () => {
  it('lists branches and peeled tags and resolves refs to exact commits', async () => {
    const connector = createGitConnector({ transport })
    const refs = await connector.refs(source('catalog'))
    expect(refs.branches).toEqual([{ name: 'main', commit: commits[1] }])
    expect(refs.tags).toEqual([{ name: 'v1.0.0', commit: commits[0] }])
    expect(refs.head).toBe(commits[1])
    await expect(connector.resolve(source('catalog'), 'v1.0.0')).resolves.toMatchObject({ commit: commits[0], kind: 'tag' })
    await expect(connector.resolve(source('catalog'), 'main')).resolves.toMatchObject({ commit: commits[1], kind: 'branch' })
    await expect(connector.resolve(source('catalog'), commits[0])).resolves.toMatchObject({ commit: commits[0], kind: 'commit' })
    await expect(connector.resolve(source('catalog'), 'nope')).rejects.toMatchObject({ code: 'REF_NOT_FOUND' })
    await expect(connector.resolve(source('catalog'), '../main')).rejects.toMatchObject({ code: 'REF_INVALID' })
  })

  it('fetches an older commit at depth 1 and verifies every object', async () => {
    const connector = createGitConnector({ transport })
    const snapshot = await connector.snapshot(source('catalog'), commits[0])
    expect(snapshot.commit).toBe(commits[0])
    expect(snapshot.has('apps/argo-cd/openkubes-app.yaml')).toBe(true)
    expect(snapshot.has('apps/broken/openkubes-app.yaml')).toBe(false)
    expect(snapshot.read('docs/big-b.txt')?.toString()).toBe(`${big}b`)
    expect(() => snapshot.read('docs/big-a.txt', 100)).toThrow(GitError)
    expect(snapshot.read('missing')).toBeNull()
    // Cached by commit: a second snapshot makes no request.
    const before = server.requests.length
    expect(await connector.snapshot(source('catalog'), commits[0])).toBe(snapshot)
    expect(server.requests.length).toBe(before)
  })

  it('sends a credential only as Basic auth and reports a refused or missing credential', async () => {
    const guarded = await startGitServer({ auth: { username: 'git', credential: 'read-only-value' } })
    try {
      createRepository(guarded.root, 'private', [{ files: { 'README.md': 'private' } }])
      const connector = createGitConnector({ transport })
      const url = guarded.url('private')
      await expect(connector.refs({ id: 'p', url, username: 'git', credential: null, ca: null })).rejects.toMatchObject({ code: 'AUTH_FAILED' })
      await expect(connector.refs({ id: 'p', url, username: 'git', credential: 'wrong', ca: null })).rejects.toMatchObject({ code: 'AUTH_FAILED' })
      const refs = await connector.refs({ id: 'p', url, username: 'git', credential: 'read-only-value', ca: null })
      expect(refs.branches).toHaveLength(1)
      expect(privateCommit).toMatch(/^[0-9a-f]{40}$/)
    } finally { await guarded.close() }
  })

  it('reports a missing repository and an unreachable server', async () => {
    const connector = createGitConnector({ transport })
    await expect(connector.refs(source('missing'))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(connector.refs({ id: 'x', url: 'http://127.0.0.1:1/x.git', username: 'git', credential: null, ca: null }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
})

describe('App discovery at a commit', () => {
  it('discovers the reference catalog and shows files read-only with digests', async () => {
    const connector = createGitConnector({ transport })
    const snapshot = await connector.snapshot(source('catalog'), commits[0])
    const { apps } = discoverApps(snapshot)
    expect(apps.map(app => [app.name, app.valid])).toEqual([['argo-cd', true], ['podinfo', true]])
    expect(apps[0]).toMatchObject({ title: 'Argo CD', scope: 'Cluster', namespace: 'argocd', environments: ['dev'],
      chart: { kind: 'external', name: 'argo-cd', version: '10.20.14', digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } })
    expect(apps[1].chart).toEqual({ kind: 'local', path: 'apps/podinfo/chart' })
    const detail = appDetail(snapshot, 'argo-cd')
    expect(detail?.readme).toContain('first App Catalog dogfood')
    expect(detail?.files.map(file => [file.path, file.roles])).toEqual([
      ['apps/argo-cd/values.yaml', ['values']],
      ['apps/argo-cd/values-dev.yaml', ['environment:dev']],
      ['apps/argo-cd/openkubes-app.yaml', ['metadata']],
    ])
    const values = detail?.files[0]
    expect(values?.digest).toBe(`sha256:${createHash('sha256').update(values?.content ?? '').digest('hex')}`)
    expect(appDetail(snapshot, 'podinfo')?.files.map(file => file.path)).toContain('apps/podinfo/chart/Chart.yaml')
    expect(appDetail(snapshot, '../etc')).toBeNull()
  })

  it('reports invalid metadata per app without hiding the valid ones', async () => {
    const connector = createGitConnector({ transport })
    const { apps } = discoverApps(await connector.snapshot(source('catalog'), commits[1]))
    expect(apps.map(app => [app.name, app.valid])).toEqual([['argo-cd', true], ['broken', false], ['podinfo', true], ['yaml-alias', false]])
    expect(apps[1].problems).toContain('spec.chart.external.digest is required: external charts must be pinned by digest')
    expect(apps[3].problems[0]).toMatch(/anchors, aliases/)
  })
})

describe('pack reader and protocol framing', () => {
  const pack = (objects: Array<{ type: number, data: Buffer, header?: Buffer }>) => {
    const parts = [Buffer.from('PACK'), Buffer.from([0, 0, 0, 2]), Buffer.alloc(4)]
    parts[2].writeUInt32BE(objects.length)
    for (const object of objects) {
      let size = object.data.length
      const header = [((object.type << 4) | (size & 15)) | (size > 15 ? 0x80 : 0)]
      size >>= 4
      while (size) { header.push((size & 0x7f) | (size > 0x7f ? 0x80 : 0)); size >>= 7 }
      parts.push(Buffer.from(header), ...(object.header ? [object.header] : []), deflateSync(object.data))
    }
    const body = Buffer.concat(parts)
    return Buffer.concat([body, createHash('sha1').update(body).digest()])
  }

  it('rejects a corrupted pack, a wrong checksum and an unresolved delta', () => {
    const valid = pack([{ type: 3, data: Buffer.from('hello') }])
    expect(readPack(valid).size).toBe(1)
    const corrupt = Buffer.from(valid)
    corrupt[corrupt.length - 1] ^= 1
    expect(() => readPack(corrupt)).toThrow(/checksum/)
    expect(() => readPack(pack([{ type: 7, data: Buffer.from([5, 5, 0x05, 104, 101, 108, 108, 111]), header: Buffer.alloc(20, 1) }]))).toThrow(/does not contain/)
    expect(() => readPack(Buffer.from('nope'))).toThrow(GitError)
  })

  it('applies deltas and refuses out-of-range copies', () => {
    const base = Buffer.from('hello world')
    // source 11, target 5, copy offset 0 size 5
    expect(applyDelta(base, Buffer.from([11, 5, 0x90, 5]), 100).toString()).toBe('hello')
    expect(() => applyDelta(base, Buffer.from([11, 20, 0x90, 20]), 100)).toThrow(/out of range/)
    expect(() => applyDelta(base, Buffer.from([11, 0xc8, 0x01]), 100)).toThrow(/too large/)
  })

  it('resolves long delta chains in any order, by offset and by id', () => {
    // Insert-only deltas: each version replaces the previous one; REF_DELTA objects come deepest first.
    const versions = Array.from({ length: 300 }, (_, i) => Buffer.from(`version ${i} `.repeat(1 + (i % 5))))
    const insert = (source: Buffer, target: Buffer) => Buffer.from([...varint(source.length), ...varint(target.length), target.length, ...target])
    const varint = (value: number) => { const out = []; do { let byte = value & 0x7f; value >>= 7; if (value) byte |= 0x80; out.push(byte) } while (value); return out }
    const refChain = [{ type: 3, data: versions[0] }, ...versions.slice(1).map((version, i) => ({ type: 7, data: insert(versions[i], version),
      header: Buffer.from(objectId('blob', versions[i]), 'hex') })).reverse()]
    const byRef = readPack(pack(refChain))
    expect(byRef.size).toBe(300)
    expect(byRef.get(objectId('blob', versions[299]))?.data.equals(versions[299])).toBe(true)
    // OFS_DELTA chain: each delta points back to the object right before it, with real pack offsets.
    const parts = [Buffer.from('PACK'), Buffer.from([0, 0, 0, 2]), Buffer.alloc(4)]
    parts[2].writeUInt32BE(versions.length)
    let offset = 12
    let previous = 0
    versions.forEach((version, i) => {
      const type = i === 0 ? 3 : 6
      const data = i === 0 ? version : insert(versions[i - 1], version)
      let size = data.length
      const header = [((type << 4) | (size & 15)) | (size > 15 ? 0x80 : 0)]
      size >>= 4
      while (size) { header.push((size & 0x7f) | (size > 0x7f ? 0x80 : 0)); size >>= 7 }
      const back: number[] = []
      if (i > 0) { let n = offset - previous; back.push(n & 127); while ((n >>= 7)) { n -= 1; back.unshift(128 | (n & 127)) } }
      const chunk = Buffer.concat([Buffer.from(header), Buffer.from(back), deflateSync(data)])
      parts.push(chunk)
      previous = offset
      offset += chunk.length
    })
    const body = Buffer.concat(parts)
    const byOffset = readPack(Buffer.concat([body, createHash('sha1').update(body).digest()]))
    expect(byOffset.size).toBe(300)
    expect(byOffset.get(objectId('blob', versions[299]))?.data.equals(versions[299])).toBe(true)
  })

  it('fetches each commit once however many requests wait, one at a time, and refuses when the queue is full', async () => {
    const started: Array<{ commit: string, reject: (error: Error) => void }> = []
    const transport = { listRefs: async () => [], fetchCommit: (_: unknown, commit: string) => new Promise<Buffer>((_resolve, reject) => { started.push({ commit, reject }) }) }
    const connector = createGitConnector({ transport, maxFetches: 1, maxWaiting: 1 })
    const source = { id: 's', url: 'https://git.example.test/r.git', username: 'git', credential: null, ca: null }
    const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(40))
    const first = connector.snapshot(source, a)
    const again = connector.snapshot(source, a)
    const queued = connector.snapshot(source, b)
    await expect(connector.snapshot(source, c)).rejects.toMatchObject({ code: 'BUSY' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started.map(item => item.commit)).toEqual([a])
    started[0].reject(new GitError('UNAVAILABLE', 'down'))
    await expect(first).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    await expect(again).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started.map(item => item.commit)).toEqual([a, b])
    started[1].reject(new GitError('UNAVAILABLE', 'down'))
    await expect(queued).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    // A cancelled request stops waiting without failing the shared fetch for others.
    const controller = new AbortController()
    const waiting = connector.snapshot(source, c, { signal: controller.signal })
    const other = connector.snapshot(source, c)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'TIMEOUT' })
    await new Promise(resolve => setTimeout(resolve, 0))
    started[2].reject(new GitError('NOT_FOUND', 'gone'))
    await expect(other).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('frames pkt-lines and refuses malformed ones', () => {
    expect(pktLine('a\n').toString()).toBe('0006a\n')
    expect([...pktLines(Buffer.from('0006a\n00000001'))]).toEqual([{ data: Buffer.from('a\n') }, { flush: true }, { delim: true }])
    expect(() => [...pktLines(Buffer.from('zzzz'))]).toThrow(GitError)
    expect(() => [...pktLines(Buffer.from('00ffabc'))]).toThrow(GitError)
  })

  it('accepts only HTTPS URLs without embedded credentials and blocks loopback and link-local addresses', () => {
    expect(parseSourceUrl('https://github.com/openkubes/catalog.git/')).toBe('https://github.com/openkubes/catalog.git')
    expect(() => parseSourceUrl('http://example.com/a.git')).toThrow(/HTTPS/)
    expect(() => parseSourceUrl('https://user:pw@example.com/a.git')).toThrow(/credential/)
    expect(() => parseSourceUrl('git@github.com:a/b.git')).toThrow(GitError)
    expect(['127.0.0.1', '169.254.169.254', '::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0'].every(blockedAddress)).toBe(true)
    expect(['10.0.0.5', '192.168.1.2', '140.82.121.3', '2001:db8::1'].some(blockedAddress)).toBe(false)
  })

  it('refuses a loopback server in production mode', async () => {
    const strict = createGitConnector({ transport: createSmartHttpTransport({ allowHttp: true }) })
    await expect(strict.refs(source('catalog'))).rejects.toMatchObject({ code: 'ADDRESS_REFUSED' })
  })
})
