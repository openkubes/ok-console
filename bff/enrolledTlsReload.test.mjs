// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { connect } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createEnrollmentProjection } from './enrollment/project.mjs'
import { createOutboundReceiver } from './enrollment/outbound.mjs'
import { enrollmentSettings, OUTBOUND_OBSERVATION_PATH } from './enrollment/settings.mjs'
import { createKubeconfigService } from './kubeconfig/http.mjs'
import { createConsoleServer } from './server.mjs'
import { issueTestCertificate } from './test-fixtures/certificates.mjs'
import { readTlsFile, requireTls13Leaf } from './tlsFiles.mjs'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal()
  return { ...fs, openSync: vi.fn(fs.openSync), readSync: vi.fn(fs.readSync) }
})

const root = mkdtempSync(join(tmpdir(), 'ok-console-enrolled-tls-'))
const clientIdentity = 'spiffe://example.test/console/pull'
const otherIdentity = 'spiffe://example.test/console/second'
const hostIdentity = 'IP:127.0.0.1'
const receiverDns = 'receiver.example.test'
const directoryEntry = Symbol('directory instead of regular file')
const ownership = { environmentId: 'dev', tenantId: 'team' }
const scope = { environmentId: 'dev', tenantIds: ['team'] }
const primary = { environment: { id: 'dev' }, clusters: [], placements: [], metrics: [], evidence: [] }
const observedPath = '/api/console-observed-state/v0alpha2'
const mediaType = 'application/json; profile="observed.openkubes.io/v0alpha2"'
const pem = (name, ext = 'crt') => readFileSync(join(root, `${name}.${ext}`))
const pair = name => ({ cert: pem(name), key: pem(name, 'key') })
const fingerprint = name => new X509Certificate(pem(name)).fingerprint256
const uidFor = name => name === 'pull' ? '12345678-1234-1234-1234-123456789abc' : '12345678-1234-1234-1234-123456789def'
const dates = {
  expired: { startDate: '20200101000000Z', endDate: '20210101000000Z' },
  future: { startDate: '20490101000000Z', endDate: '20510101000000Z' },
}

beforeAll(() => {
  const issue = (name, issuer, extensions, dates_, key = ['ec', '-pkeyopt', 'ec_paramgen_curve:P-256']) => {
    execFileSync('openssl', ['req', '-new', '-newkey', ...key, '-nodes',
      '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.csr`], { cwd: root, stdio: 'ignore' })
    issueTestCertificate({ root, name, issuer, selfSigned: name === issuer, extensions, ...dates_ })
  }
  for (const ca of ['old-ca', 'new-ca', 'client-ca']) {
    issue(ca, ca, 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n')
  }
  for (const [name, ca, san] of [['old-server', 'old-ca', hostIdentity], ['new-server', 'new-ca', hostIdentity],
    ['old-dns', 'old-ca', `DNS:${receiverDns}`], ['new-dns', 'new-ca', `DNS:${receiverDns}`],
    ['wildcard-dns', 'new-ca', 'DNS:*.example.test'], ['wrong-host', 'new-ca', 'DNS:other.example.test']]) {
    issue(name, ca, `extendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`)
  }
  for (const [name, uri] of [['old-client', clientIdentity], ['new-client', clientIdentity], ['second-client', otherIdentity],
    ['two-uris', `${clientIdentity},URI:${otherIdentity}`]]) {
    issue(name, 'client-ca', `extendedKeyUsage=clientAuth\nsubjectAltName=URI:${uri}\n`)
  }
  issue('rsa-client', 'client-ca', `extendedKeyUsage=clientAuth\nsubjectAltName=URI:${clientIdentity}\n`, undefined, ['rsa:2048'])
  issue('rsa-server', 'new-ca', `extendedKeyUsage=serverAuth\nsubjectAltName=${hostIdentity}\n`, undefined, ['rsa:2048'])
  const unsupportedCurve = ['ec', '-pkeyopt', 'ec_paramgen_curve:secp256k1']
  issue('k1-client', 'client-ca', `extendedKeyUsage=clientAuth\nsubjectAltName=URI:${clientIdentity}\n`, undefined, unsupportedCurve)
  issue('k1-server', 'new-ca', `extendedKeyUsage=serverAuth\nsubjectAltName=${hostIdentity}\n`, undefined, unsupportedCurve)
  execFileSync('openssl', ['genpkey', '-genparam', '-algorithm', 'DSA', '-pkeyopt', 'dsa_paramgen_bits:2048',
    '-out', 'dsa-params.pem'], { cwd: root, stdio: 'ignore' })
  issue('dsa-client', 'client-ca', `extendedKeyUsage=clientAuth\nsubjectAltName=URI:${clientIdentity}\n`, undefined, ['param:dsa-params.pem'])
  issue('dsa-server', 'new-ca', `extendedKeyUsage=serverAuth\nsubjectAltName=${hostIdentity}\n`, undefined, ['param:dsa-params.pem'])
  for (const [kind, interval] of Object.entries(dates)) {
    issue(`${kind}-server`, 'new-ca', `extendedKeyUsage=serverAuth\nsubjectAltName=${hostIdentity}\n`, interval)
    issue(`${kind}-client`, 'client-ca', `extendedKeyUsage=clientAuth\nsubjectAltName=URI:${clientIdentity}\n`, interval)
  }
}, 20_000)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const projected = initial => {
  const dir = mkdtempSync(join(root, 'volume-'))
  let generation = 0
  for (const file of ['cert', 'key']) symlinkSync(`..data/${file}`, join(dir, file))
  const publish = ({ cert, key }) => {
    const name = `generation-${++generation}`
    mkdirSync(join(dir, name))
    if (cert !== undefined) writeFileSync(join(dir, name, 'cert'), cert)
    if (key === directoryEntry) mkdirSync(join(dir, name, 'key'))
    else if (key !== undefined) writeFileSync(join(dir, name, 'key'), key)
    symlinkSync(name, join(dir, '..next'))
    renameSync(join(dir, '..next'), join(dir, '..data'))
  }
  publish(initial)
  return { certificateFile: join(dir, 'cert'), privateKeyFile: join(dir, 'key'), publish }
}

const changes = (kind, foreign) => {
  const good = pair(`new-${kind}`)
  return {
    missing: { cert: good.cert },
    'not a regular file': { ...good, key: directoryEntry },
    empty: { ...good, cert: Buffer.alloc(0) },
    oversize: { ...good, key: Buffer.alloc(65537) },
    'malformed certificate PEM': { ...good, cert: Buffer.from('not a certificate') },
    'malformed key PEM': { ...good, key: Buffer.from('not a private key') },
    'key mismatch': { ...good, key: pem(foreign, 'key') },
    expired: pair(`expired-${kind}`),
    'not yet valid': pair(`future-${kind}`),
    'half-written pair': { cert: good.cert, key: pem(`old-${kind}`, 'key') },
    'foreign route pair': pair(foreign),
  }
}

const mixedPairs = (kind) => ({
  'RSA cert + EC key': { cert: pem(`rsa-${kind}`), key: pem(`new-${kind}`, 'key') },
  'EC cert + RSA key': { cert: pem(`new-${kind}`), key: pem(`rsa-${kind}`, 'key') },
})
const nonPem = (kind) => {
  const material = pair(`new-${kind}`)
  const text = Buffer.from('Certificate inspection output\n')
  return {
    'text before certificate PEM': { ...material, cert: Buffer.concat([text, material.cert]) },
    'text after certificate PEM': { ...material, cert: Buffer.concat([material.cert, text]) },
  }
}
const withEcParameters = (name) => {
  const { cert, key } = pair(name)
  const parameters = execFileSync('openssl', ['ecparam', '-name', 'prime256v1'])
  return { cert, key: Buffer.concat([parameters, key]) }
}
const pullWarning = route => `Enrolled Pull TLS reload failed for route ${route}; keeping any last good material.`

const silence = onTestFinished => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => warn.mockRestore())
  return warn
}
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const close = server => new Promise((resolve, reject) => {
  server.closeAllConnections()
  server.close(error => error ? reject(error) : resolve())
})

const observation = name => {
  const clusterId = `cluster-${name}`
  const evidenceId = `ev-${name}-hosting-state`
  const observedAt = new Date().toISOString()
  const host = { id: clusterId, name, role: 'Workload cluster', profile: 'Kubernetes observation', provider: 'Kubernetes',
    region: 'unknown', kubernetesVersion: 'unknown', compatibility: 'Read only', readiness: 'Ready',
    contractVersion: 'unknown', revision: 'unknown', capabilities: [], lifecycle: [], evidenceId, ownership }
  const evidence = { id: evidenceId, clusterId, title: 'Hosting observation', type: 'Observation', outcome: 'Ready',
    contract: 'unknown', revision: 'unknown', source: 'Authenticated hosting-cluster Kubernetes API', summary: 'Cluster available',
    observedAt, classification: 'Current', ownership }
  return { apiVersion: 'observed.openkubes.io/v0alpha2', kind: 'ConsoleObservedState',
    metadata: { observedAt, sourceRevision: 'unknown' },
    data: { environment: { id: 'dev', displayName: 'Development' }, metrics: [], placements: [],
      clusters: [host, { ...host, id: 'cluster-management', name: 'management', role: 'Management plane', evidenceId: 'ev-management' }],
      evidence: [evidence, { ...evidence, id: 'ev-management', clusterId: 'cluster-management' }],
      clusterIdentity: { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uidFor(name) } } }
}

const producer = async (name, onTestFinished) => {
  const received = []
  const options = { ca: pem('client-ca'), minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true }
  const server = createServer({ ...pair('old-server'), ...options }, (req, res) => {
    received.push(req.socket.getPeerCertificate().fingerprint256)
    res.writeHead(200, { 'content-type': mediaType }).end(JSON.stringify(observation(name)))
  })
  const port = await listen(server)
  onTestFinished(() => close(server))
  return { received, endpoint: `https://127.0.0.1:${port}${observedPath}`,
    renew: () => server.setSecureContext({ ...pair('new-server'), ...options }) }
}

const pull = async (onTestFinished, { initial = pair('old-client'), second = false, productionClock = false } = {}) => {
  const directory = mkdtempSync(join(root, 'settings-'))
  const settings = join(directory, 'enrollment.json')
  const ca = join(root, 'client-ca.crt')
  const first = await producer('pull', onTestFinished)
  const other = second ? await producer('second', onTestFinished) : undefined
  const files = projected(initial)
  const otherFiles = second ? projected(pair('second-client')) : undefined
  const route = (name, target, mount, identity) => ({ id: name, clusterName: name, namespace: 'observation',
    expectedClusterUid: uidFor(name), endpoint: target.endpoint, ingressPeers: [], clientIdentity: identity, clientCaFile: ca,
    clientCertificateFile: mount.certificateFile, clientKeyFile: mount.privateKeyFile })
  const routesJSON = [route('pull', first, files, clientIdentity)]
  if (second) routesJSON.push(route('second', other, otherFiles, otherIdentity))
  writeFileSync(settings, JSON.stringify({ chart: { archive: 'https://example.test/chart', sha256: 'a'.repeat(64),
    image: `example.test/observer@sha256:${'b'.repeat(64)}` }, routes: routesJSON }))
  let monotonic = 0
  if (productionClock) {
    const descriptor = Object.getOwnPropertyDescriptor(performance, 'now')
    Object.defineProperty(performance, 'now', { configurable: true, value: () => monotonic })
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(performance, 'now', descriptor)
      else delete performance.now
    })
  }
  const { routes } = await enrollmentSettings(settings, { ...ownership, readOnly: true,
    ...(productionClock ? {} : { tlsReloadNow: () => monotonic }) })
  const oldTrust = `${pem('old-ca')}\n${pem('new-ca')}`
  const newTrust = pem('new-ca').toString()
  const rows = [...routes.keys()].map(name => ({ route_id: name, cluster_uid: uidFor(name), connection_method: 'Pull',
    environment_id: 'dev', tenant_id: 'team', intent_id: `${name}-intent`, activated_at: new Date(), revoked_at: null,
    server_certificate: oldTrust }))
  const store = { eligible: async () => rows.map(row => ({ ...row })), activate: async () => true }
  const projection = createEnrollmentProjection({ routes, store })
  const service = createKubeconfigService({ routes, store, pepper: Buffer.alloc(32),
    profiles: new Map([['pull', { clusterUid: uidFor('pull'), oidcIssuer: 'https://example.test' }]]) })
  const authorization = { identity: { id: 'tester', identitySource: 'Local' }, scope, sessionId: 'test-session' }
  const prepare = () => service.prepare({ operation: 'availability', clusterId: 'cluster-pull', authorization,
    source: { readSnapshot: async () => primary }, now: () => new Date(), reauthorize: async () => ({ ...authorization, allowed: true }) })
  return { first, other, files, otherFiles, rows, newTrust, prepare,
    project: () => projection({ primary, scope, resource: '/clusters' }), tick: () => { monotonic += 30_000 } }
}

describe('TLS 1.3 leaf key allowlist', () => {
  it.each([
    ['rsa', undefined, true], ['rsa-pss', undefined, true], ['ed25519', undefined, true], ['ed448', undefined, true],
    ['ec', 'prime256v1', true], ['ec', 'secp384r1', true], ['ec', 'secp521r1', true],
    ['dsa', undefined, false], ['ec', 'secp256k1', false], ['ec', undefined, false],
    ['x25519', undefined, false], [undefined, undefined, false],
  ])('checks type %s and curve %s (accepted: %s)', (asymmetricKeyType, namedCurve, accepted) => {
    const leaf = { publicKey: { asymmetricKeyType, ...(namedCurve ? { asymmetricKeyDetails: { namedCurve } } : {}) } }
    const validate = () => requireTls13Leaf(leaf)
    if (accepted) expect(validate).not.toThrow()
    else expect(validate).toThrow('unsupported key type or curve')
  })
})

describe('bounded TLS file reader', () => {
  it('checks the opened file, including its type and size', () => {
    const dir = mkdtempSync(join(root, 'bounds-'))
    const file = join(dir, 'material')
    expect(() => readTlsFile(dir)).toThrow('Unexpected TLS file type or size.')
    for (const size of [0, 65537]) {
      writeFileSync(file, Buffer.alloc(size))
      expect(() => readTlsFile(file)).toThrow('Unexpected TLS file type or size.')
    }
  })

  it('caps bytes read from a file that grows after fstat and closes its handle', ({ onTestFinished }) => {
    const file = join(mkdtempSync(join(root, 'growth-')), 'material')
    writeFileSync(file, 'one')
    const open = vi.mocked(openSync).getMockImplementation()
    const read = vi.mocked(readSync).getMockImplementation()
    let handle
    let readBytes = 0
    vi.mocked(openSync).mockImplementation((...args) => {
      const fd = open(...args)
      if (args[0] === file) handle = fd
      return fd
    })
    vi.mocked(readSync).mockImplementation((fd, ...args) => {
      if (fd !== handle) return read(fd, ...args)
      if (readBytes === 0) truncateSync(file, 128 * 1024)
      const count = read(fd, ...args)
      readBytes += count
      return count
    })
    onTestFinished(() => {
      vi.mocked(openSync).mockImplementation(open)
      vi.mocked(readSync).mockImplementation(read)
    })
    expect(() => readTlsFile(file)).toThrow('Unexpected TLS file size.')
    expect(readBytes).toBe(65537)
    expect(() => fstatSync(handle)).toThrow(/EBADF/)
  })
})

describe('enrolled Pull TLS reload', () => {
  it('shares a bounded pair cache between projection and kubeconfig with projected-volume swaps', async ({ onTestFinished }) => {
    const p = await pull(onTestFinished)
    await p.project()
    expect(p.first.received).toEqual([fingerprint('old-client')])
    vi.mocked(openSync).mockClear()
    p.tick()
    await p.prepare()
    expect(openSync).not.toHaveBeenCalledWith(p.files.privateKeyFile, expect.any(Number))
    p.files.publish(pair('new-client'))
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('old-client'))
    p.tick()
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
    p.files.publish(pair('old-client'))
    await p.project()
    expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
  })

  it('reloads through settings with the production monotonic clock', async ({ onTestFinished }) => {
    const p = await pull(onTestFinished, { productionClock: true })
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('old-client'))
    p.files.publish(pair('new-client'))
    p.tick()
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
  })

  it('logs one distinguishable warning for each failing route', async ({ onTestFinished }) => {
    const warning = silence(onTestFinished)
    const p = await pull(onTestFinished, { second: true })
    p.files.publish({})
    p.otherFiles.publish({})
    p.tick()
    await p.project()
    p.tick()
    await p.project()
    expect(warning.mock.calls.map(([line]) => line).sort()).toEqual([pullWarning('pull'), pullWarning('second')])
  })

  for (const direction of ['RSA cert + EC key', 'EC cert + RSA key']) {
    it(`keeps the Pull leaf for ${direction}, then loads a matching RSA pair`, async ({ onTestFinished }) => {
      const warning = silence(onTestFinished)
      const p = await pull(onTestFinished)
      p.files.publish(mixedPairs('client')[direction])
      p.tick()
      await p.prepare()
      expect(p.first.received).toEqual([fingerprint('old-client')])
      expect(warning.mock.calls).toEqual([[pullWarning('pull')]])
      p.files.publish(pair('rsa-client'))
      p.tick()
      await p.prepare()
      expect(p.first.received.at(-1)).toBe(fingerprint('rsa-client'))
    })
  }

  for (const [algorithm, leaf] of [['secp256k1', 'k1-client'], ['DSA-2048', 'dsa-client']]) {
    it(`keeps the Pull leaf when a replacement uses ${algorithm}`, async ({ onTestFinished }) => {
      const warning = silence(onTestFinished)
      const p = await pull(onTestFinished)
      p.files.publish(pair(leaf))
      p.tick()
      await p.prepare()
      expect(p.first.received).toEqual([fingerprint('old-client')])
      expect(warning.mock.calls).toEqual([[pullWarning('pull')]])
      p.files.publish(pair('new-client'))
      p.tick()
      await p.prepare()
      expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
    })
  }

  it('reloads a Pull key with leading EC PARAMETERS', async ({ onTestFinished }) => {
    const p = await pull(onTestFinished)
    p.files.publish(withEcParameters('new-client'))
    p.tick()
    await p.prepare()
    expect(p.first.received).toEqual([fingerprint('new-client')])
  })

  it('refuses non-PEM text in Pull certificate files', async ({ onTestFinished }) => {
    const warning = silence(onTestFinished)
    const p = await pull(onTestFinished)
    for (const [label, material] of Object.entries(nonPem('client'))) {
      p.files.publish(material)
      p.tick()
      await p.prepare()
      expect(p.first.received.at(-1), label).toBe(fingerprint('old-client'))
    }
    expect(warning.mock.calls).toEqual([[pullWarning('pull')]])
  })

  it('retains the previous leaf through every invalid replacement and isolates two routes', async ({ onTestFinished }) => {
    const warning = silence(onTestFinished)
    const p = await pull(onTestFinished, { second: true })
    const invalid = Object.entries({ ...changes('client', 'second-client'), 'multiple URI SANs': pair('two-uris') })
    for (const [label, bad] of invalid) {
      p.files.publish(bad)
      p.tick()
      await p.project()
      expect(p.first.received.at(-1), label).toBe(fingerprint('old-client'))
      expect(p.other.received.at(-1), label).toBe(fingerprint('second-client'))
      await p.prepare()
    }
    expect(p.first.received).toHaveLength(2 * invalid.length)
    expect(p.other.received).toHaveLength(invalid.length)
    expect(warning.mock.calls).toEqual([[pullWarning('pull')]])
    p.files.publish(pair('new-client'))
    p.tick()
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
    p.files.publish({})
    p.tick()
    await p.project()
    expect(warning).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('enforces the row trust bundle per request (reload fails: %s)', async (badReload) => {
    const cleanups = []
    try {
      silence(fn => cleanups.push(fn))
      const p = await pull(fn => cleanups.push(fn))
      await p.prepare()
      if (badReload) p.files.publish({})
      p.tick()
      p.rows[0].server_certificate = p.newTrust
      await expect(p.prepare()).rejects.toMatchObject({ reason: 'OBSERVATION_UNVERIFIED' })
      expect((await p.project()).clusters[0].readiness).toBe('Unknown')
      expect(p.first.received).toHaveLength(1)
      p.first.renew()
      await p.prepare()
      expect((await p.project()).clusters[0].readiness).toBe('Ready')
      expect(p.first.received).toEqual(Array(3).fill(fingerprint('old-client')))
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })

  it('recovers from malformed startup PEM without promoting it into last-good', async ({ onTestFinished }) => {
    silence(onTestFinished)
    const p = await pull(onTestFinished, { initial: { cert: Buffer.from('malformed'), key: pem('old-client', 'key') } })
    await expect(p.prepare()).rejects.toMatchObject({ reason: 'OBSERVATION_UNVERIFIED' })
    expect(p.first.received).toHaveLength(0)
    p.files.publish(pair('new-client'))
    p.tick()
    await p.prepare()
    expect(p.first.received).toEqual([fingerprint('new-client')])
  })

  it('keeps the old leaf if the volume swaps after key open, then recovers', async ({ onTestFinished }) => {
    silence(onTestFinished)
    const p = await pull(onTestFinished)
    p.files.publish(pair('new-client'))
    const open = vi.mocked(openSync).getMockImplementation()
    vi.mocked(openSync).mockImplementation((...args) => {
      const fd = open(...args)
      if (args[0] === p.files.privateKeyFile) {
        vi.mocked(openSync).mockImplementation(open)
        p.files.publish(pair('new-client'))
      }
      return fd
    })
    onTestFinished(() => vi.mocked(openSync).mockImplementation(open))
    p.tick()
    await p.prepare()
    expect(p.first.received).toEqual([fingerprint('old-client')])
    p.tick()
    await p.prepare()
    expect(p.first.received.at(-1)).toBe(fingerprint('new-client'))
  })
})

const receiver = async (onTestFinished, { dev = false, dns = false } = {}) => {
  const files = projected(pair(dns ? 'old-dns' : 'old-server'))
  const unused = projected(pair('wrong-host'))
  const settings = { ...ownership, namespace: 'observation', listenPort: 8443,
    url: new URL(`https://${dns ? receiverDns : '127.0.0.1'}:8443${OUTBOUND_OBSERVATION_PATH}`) }
  const row = { environment_id: 'dev', tenant_id: 'team', cluster_uid: uidFor('pull'), route_id: 'pull', intent_id: 'pull-intent' }
  const receiveOutbound = vi.fn(async () => true)
  const receive = createOutboundReceiver({ settings, store: { receiveOutbound,
    outboundPeer: async (fp) => fp === fingerprint('old-client') ? row : undefined } })
  const mountEnv = (prefix, { certificateFile, privateKeyFile }) => ({
    [`${prefix}_CERT_FILE`]: certificateFile, [`${prefix}_KEY_FILE`]: privateKeyFile })
  const runtime = await createConsoleServer({
    env: { OK_CONSOLE_ENROLLMENT_FILE: '/test/enrollment.json', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_OBSERVED_STATE_URL: `https://127.0.0.1:8445${observedPath}`, OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_OBSERVED_STATE_CA_FILE: '/test/ca', OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: '/test/cert',
      OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: '/test/key',
      ...mountEnv('OK_CONSOLE_LOCAL_TLS', dev ? unused : files),
      ...(dev ? { OK_CONSOLE_PROFILE: 'ok-kubernetes-dev', OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true',
        OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: 'password-single-operator', ...mountEnv('OK_CONSOLE_K8S_DEV_CONSOLE_TLS', files) } : {}),
    },
    sessionRuntimeFactory: async () => ({ authorizer: async () => ({ allowed: false }), enrollment: { outbound: { ...settings, receive } } }),
    sourceFactory: () => ({ readSnapshot: async () => primary }),
  })
  const server = runtime.outboundServer
  const port = await listen(server)
  onTestFinished(async () => { if (server.listening) await close(server) })
  const ca = [pem('old-ca'), pem('new-ca')]
  const post = ({ client = 'old-client', maxVersion = 'TLSv1.3' } = {}) => new Promise((resolve, reject) => {
    const content = JSON.stringify(observation('pull'))
    const req = request({ host: '127.0.0.1', port, ca, agent: false, ...pair(client), path: OUTBOUND_OBSERVATION_PATH,
      ...(dns ? { servername: receiverDns } : {}),
      method: 'POST', minVersion: 'TLSv1.2', maxVersion, headers: { 'content-type': mediaType, 'content-length': Buffer.byteLength(content) } }, res => {
      const fp = res.socket.getPeerCertificate().fingerprint256
      res.resume().on('end', () => resolve({ status: res.statusCode, fp }))
    })
    req.on('error', reject).end(content)
  })
  return { server, main: runtime.server, port, ca, post, files, receiveOutbound }
}

const receiverClock = onTestFinished => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  onTestFinished(() => vi.useRealTimers())
  return () => vi.advanceTimersByTime(30_000)
}

describe('Outbound receiver TLS reload', () => {
  it('uses the selected dev volume; keeps old connections, TLS 1.3, and real peer authorization', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    const schedule = vi.spyOn(globalThis, 'setInterval')
    onTestFinished(() => schedule.mockRestore())
    const r = await receiver(onTestFinished, { dev: true })
    const timer = schedule.mock.results[0].value
    expect(timer.hasRef()).toBe(false)
    const mainPort = await listen(r.main)
    onTestFinished(() => close(r.main))
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('old-server') })
    const sock = connect({ host: '127.0.0.1', port: r.port, ca: r.ca, ...pair('old-client'), minVersion: 'TLSv1.3' })
    onTestFinished(() => sock.destroy())
    await once(sock, 'secureConnect')
    expect(sock.getPeerCertificate().fingerprint256).toBe(fingerprint('old-server'))
    r.files.publish(pair('new-server'))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-server') })
    const main = connect({ host: '127.0.0.1', port: mainPort, ca: r.ca })
    try {
      await once(main, 'secureConnect')
      expect(main.getPeerCertificate().fingerprint256).toBe(fingerprint('old-server'))
    } finally {
      main.destroy()
    }
    expect(await r.post({ client: 'second-client' })).toEqual({ status: 403, fp: fingerprint('new-server') })
    await expect(r.post({ maxVersion: 'TLSv1.2' })).rejects.toThrow(/alert protocol version/i)
    const payload = JSON.stringify(observation('pull'))
    const data = []
    sock.on('data', chunk => data.push(chunk))
    sock.write(`POST ${OUTBOUND_OBSERVATION_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: ${mediaType}\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
    await once(sock, 'end')
    expect(Buffer.concat(data).toString()).toMatch(/^HTTP\/1.1 204 /)
    expect(r.receiveOutbound).toHaveBeenCalledTimes(3)
    await close(r.server)
    expect(vi.getTimerCount()).toBe(0)
  })

  for (const direction of ['RSA cert + EC key', 'EC cert + RSA key']) {
    it(`keeps the receiver leaf for ${direction}, then loads a matching RSA pair`, async ({ onTestFinished }) => {
      const tick = receiverClock(onTestFinished)
      const warning = silence(onTestFinished)
      const r = await receiver(onTestFinished)
      r.files.publish(mixedPairs('server')[direction])
      tick()
      expect(await r.post()).toEqual({ status: 204, fp: fingerprint('old-server') })
      expect(warning).toHaveBeenCalledTimes(1)
      r.files.publish(pair('rsa-server'))
      tick()
      expect(await r.post()).toEqual({ status: 204, fp: fingerprint('rsa-server') })
    })
  }

  for (const [algorithm, leaf] of [['secp256k1', 'k1-server'], ['DSA-2048', 'dsa-server']]) {
    it(`keeps the receiver leaf when a replacement uses ${algorithm}`, async ({ onTestFinished }) => {
      const tick = receiverClock(onTestFinished)
      const warning = silence(onTestFinished)
      const r = await receiver(onTestFinished)
      r.files.publish(pair(leaf))
      tick()
      expect(await r.post()).toEqual({ status: 204, fp: fingerprint('old-server') })
      expect(warning).toHaveBeenCalledTimes(1)
      r.files.publish(pair('new-server'))
      tick()
      expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-server') })
    })
  }

  it('reloads a receiver key with leading EC PARAMETERS', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    const r = await receiver(onTestFinished)
    r.files.publish(withEcParameters('new-server'))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-server') })
  })

  it('refuses non-PEM text in receiver certificate files', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    const warning = silence(onTestFinished)
    const r = await receiver(onTestFinished)
    for (const [label, material] of Object.entries(nonPem('server'))) {
      r.files.publish(material)
      tick()
      expect(await r.post(), label).toEqual({ status: 204, fp: fingerprint('old-server') })
    }
    expect(warning).toHaveBeenCalledTimes(1)
  })

  it('retains the old leaf for invalid files, foreign route pairs, and the wrong hostname', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    const warning = silence(onTestFinished)
    const r = await receiver(onTestFinished)
    for (const [label, bad] of Object.entries({ ...changes('server', 'second-client'), 'wrong hostname': pair('wrong-host') })) {
      r.files.publish(bad)
      tick()
      expect(await r.post(), label).toEqual({ status: 204, fp: fingerprint('old-server') })
    }
    expect(warning.mock.calls).toEqual([['Outbound receiver TLS reload failed; keeping the last good material.']])
    r.files.publish(pair('new-server'))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-server') })
    r.files.publish({})
    tick()
    expect(warning).toHaveBeenCalledTimes(2)
  })

  it('requires an exact receiver DNS SAN, not a matching wildcard', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    silence(onTestFinished)
    const r = await receiver(onTestFinished, { dns: true })
    r.files.publish(pair('wildcard-dns'))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('old-dns') })
    r.files.publish(pair('new-dns'))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-dns') })
  })

  it('retains the old receiver context across a mid-read volume swap, then recovers', async ({ onTestFinished }) => {
    const tick = receiverClock(onTestFinished)
    silence(onTestFinished)
    const r = await receiver(onTestFinished)
    r.files.publish(pair('new-server'))
    const open = vi.mocked(openSync).getMockImplementation()
    vi.mocked(openSync).mockImplementation((...args) => {
      const fd = open(...args)
      if (args[0] === r.files.privateKeyFile) {
        vi.mocked(openSync).mockImplementation(open)
        r.files.publish(pair('new-server'))
      }
      return fd
    })
    onTestFinished(() => vi.mocked(openSync).mockImplementation(open))
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('old-server') })
    tick()
    expect(await r.post()).toEqual({ status: 204, fp: fingerprint('new-server') })
  })
})
