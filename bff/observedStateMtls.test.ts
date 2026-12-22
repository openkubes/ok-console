// @vitest-environment node
import './test-fixtures/failureCapture'

import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { TLSSocket } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FixtureObservedStateAdapter } from './adapters/fixtureObservedState.mjs'
import { createObservedStateMtlsFetchFromFiles } from './adapters/mtlsFetch.mjs'
import { createObservedStateSource, createOk162SecondarySource } from './source.mjs'
import { issueTestCertificate } from './test-fixtures/certificates.mjs'
import { classifySourceFailure } from './adapters/sourceFailure.mjs'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, openSync: vi.fn(actual.openSync) }
})

const root = mkdtempSync(join(tmpdir(), 'ok-console-mtls-'))
let server: Server
let port: number
const openssl = (...arguments_: string[]) => execFileSync('openssl', arguments_, { stdio: 'ignore' })

const issue = (name: string, ca: string, usage: string, san: string, keyOptions?: string[]) => {
  if (keyOptions) openssl('genpkey', ...keyOptions, '-out', join(root, `${name}.key`))
  else openssl('genrsa', '-out', join(root, `${name}.key`), '2048')
  openssl('req', '-new', '-key', join(root, `${name}.key`), '-subj', `/CN=${name}`, '-out', join(root, `${name}.csr`))
  issueTestCertificate({ root, name, issuer: ca, selfSigned: name === ca, extensions: `extendedKeyUsage=${usage}\nsubjectAltName=${san}\n` })
}

const createCa = (name: string) => {
  openssl('genrsa', '-out', join(root, `${name}.key`), '2048')
  openssl('req', '-new', '-key', join(root, `${name}.key`), '-subj', `/CN=${name}`, '-out', join(root, `${name}.csr`))
  issueTestCertificate({ root, name, issuer: name, selfSigned: true, extensions: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' })
}

beforeAll(async () => {
  createCa('trusted-ca')
  createCa('rogue-ca')
  issue('localhost', 'trusted-ca', 'serverAuth', 'DNS:localhost')
  issue('console-bff', 'trusted-ca', 'clientAuth', 'URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console')

  issue('old-console', 'trusted-ca', 'clientAuth', 'URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console-bff')
  issue('other-client', 'trusted-ca', 'clientAuth', 'URI:spiffe://openkubes.io/ns/other-namespace/sa/ok-console')
  issue('renewed-client', 'trusted-ca', 'clientAuth', 'URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console')
  const identity = 'URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console'
  issue('ec-client', 'trusted-ca', 'clientAuth', identity, ['-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1'])
  issue('k1-client', 'trusted-ca', 'clientAuth', identity, ['-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:secp256k1'])
  const dsaParams = join(root, 'dsa-params.pem')
  openssl('genpkey', '-genparam', '-algorithm', 'DSA', '-pkeyopt', 'dsa_paramgen_bits:2048', '-out', dsaParams)
  issue('dsa-client', 'trusted-ca', 'clientAuth', identity, ['-paramfile', dsaParams])
  issue('pinned-server', 'pinned-server', 'serverAuth', 'DNS:localhost')
  issue('renewed-server', 'rogue-ca', 'serverAuth', 'DNS:localhost')
  const issueDated = (name: string, startDate: string, endDate: string, ca?: boolean) => {
    openssl('genrsa', '-out', join(root, `${name}.key`), '2048')
    openssl('req', '-new', '-key', join(root, `${name}.key`), '-subj', `/CN=${name}`, '-out', join(root, `${name}.csr`))
    issueTestCertificate({ root, name, issuer: ca ? name : 'trusted-ca', selfSigned: !!ca, startDate, endDate,
      extensions: ca ? 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n'
        : 'extendedKeyUsage=clientAuth\nsubjectAltName=URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console\n' })
  }
  issueDated('expired-client', '20200101000000Z', '20210101000000Z')
  issueDated('future-client', '20450101000000Z', '20500101000000Z')
  issueDated('expired-ca', '20200101000000Z', '20210101000000Z', true)

  const fixture = await new FixtureObservedStateAdapter(undefined, { now: () => new Date('2026-08-21T18:00:00Z') }).readSnapshot()
  const envelope = {
    apiVersion: 'observed.openkubes.io/v0alpha2',
    kind: 'ConsoleObservedState',
    metadata: { observedAt: fixture.observedAt, sourceRevision: fixture.sourceRevision },
    data: {
      environment: fixture.environment,
      metrics: fixture.metrics,
      clusters: fixture.clusters,
      placements: fixture.placements,
      evidence: fixture.evidence,
    },
  }
  server = createServer({
    key: readFileSync(join(root, 'localhost.key')),
    cert: readFileSync(join(root, 'localhost.crt')),
    ca: readFileSync(join(root, 'trusted-ca.crt')),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  }, (request, response) => {
    const peer = (request.socket as TLSSocket).getPeerCertificate()
    if (peer.subjectaltname !== 'URI:spiffe://openkubes.io/ns/openkubes-console/sa/ok-console') {
      response.writeHead(403, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'workload_identity_required' }))
      return
    }
    const body = JSON.stringify(envelope)
    response.writeHead(200, { 'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"', 'Content-Length': Buffer.byteLength(body) })
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mTLS test server did not expose a port.')
  port = address.port
}, 30_000)

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  rmSync(root, { recursive: true, force: true })
})

const environment = (hostname = 'localhost') => ({
  OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
  OK_CONSOLE_OBSERVED_STATE_URL: `https://${hostname}:${port}/api/console-observed-state/v0alpha2`,
  OK_CONSOLE_OBSERVED_STATE_CA_FILE: join(root, 'trusted-ca.crt'),
  OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: join(root, 'console-bff.crt'),
  OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: join(root, 'console-bff.key'),
})

describe('observed-state mTLS client profile', () => {
  it('presents the Console workload identity and verifies the producer', async () => {
    const snapshot = await createObservedStateSource(environment(), {
      now: () => new Date('2026-08-21T18:01:00Z'),
    }).readSnapshot().catch((error: unknown) => {
      console.error(JSON.stringify({ test: 'verified-mtls-source', ...classifySourceFailure(error) }))
      throw error
    })

    expect(snapshot.sourceRevision).toBe('kubernetes:v1.35.5+rke2r1;nodes:31461260;deployment:31452633')
    expect(snapshot.clusters[0].name).toBe('ok-mgmt')
  })

  it.each(['old-console', 'other-client'])('rejects the trusted but wrong %s workload identity', async (identity) => {
    const wrongIdentity = {
      ...environment(),
      OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: join(root, `${identity}.crt`),
      OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: join(root, `${identity}.key`),
    }
    const error = await createObservedStateSource(wrongIdentity).readSnapshot().then(() => undefined, (failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('The observed platform source is unavailable.')
    expect(classifySourceFailure(error)).toMatchObject({ class: 'INCONCLUSIVE', reason: 'IDENTITY_REJECTED', httpStatus: 'IDENTITY_REJECTED' })
  })

  it('requires all three bounded mounted trust files', () => {
    const missingKey = { ...environment(), OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: '' }
    expect(() => createObservedStateSource(missingKey)).toThrow('OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE is required')
  })

  it('rejects an untrusted producer CA and a mismatched DNS identity', async () => {
    const untrusted = { ...environment(), OK_CONSOLE_OBSERVED_STATE_CA_FILE: join(root, 'rogue-ca.crt') }
    await expect(createObservedStateSource(untrusted).readSnapshot()).rejects.toThrow()
    await expect(createObservedStateSource(environment('127.0.0.1')).readSnapshot()).rejects.toThrow()
  })
})

const pem = (name: string) => readFileSync(join(root, name))
const fingerprint = (name: string) => new X509Certificate(pem(`${name}.crt`)).fingerprint256

const projectedTls = (initialCa = pem('trusted-ca.crt')) => {
  const directory = mkdtempSync(join(root, 'projection-'))
  const files = ['ca.crt', 'tls.crt', 'tls.key']
  for (const name of files) symlinkSync(`..data/${name}`, join(directory, name))
  const [caFile, certificateFile, privateKeyFile] = files.map(name => join(directory, name))
  let generation = 0
  let time = 0
  const publish = ({ ca = initialCa, cert = 'console-bff', key = pem(`${cert}.key`) } = {}) => {
    const name = `generation-${generation++}`
    const path = join(directory, name)
    mkdirSync(path)
    const material = [ca, pem(`${cert}.crt`), key]
    files.forEach((file, index) => writeFileSync(join(path, file), material[index], { mode: 0o600 }))
    symlinkSync(name, join(directory, '..next'))
    renameSync(join(directory, '..next'), join(directory, '..data'))
  }
  publish()
  return { caFile, certificateFile, privateKeyFile, publish, tick: (ms = 30_000) => { time += ms }, now: () => time }
}

const startPeer = async (leaf: string) => {
  let finish: (() => void) | undefined
  const peer = createServer({
    cert: pem(`${leaf}.crt`), key: pem(`${leaf}.key`), ca: pem('trusted-ca.crt'), requestCert: true, rejectUnauthorized: true,
  }, (request, response) => {
    const presented = (request.socket as TLSSocket).getPeerCertificate().fingerprint256
    response.writeHead(200, { 'Content-Type': 'text/plain' })
    if (request.url === '/hold') {
      finish = () => response.end(presented)
      response.flushHeaders()
    } else response.end(presented)
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve))
  const { port } = peer.address() as { port: number }
  return { url: `https://localhost:${port}`, port, finish: () => finish?.(), close: async () => {
    peer.closeAllConnections()
    await new Promise<void>((resolve, reject) => peer.close(error => error ? reject(error) : resolve()))
  } }
}

describe('observed-state file-backed TLS reload', () => {
  it('presents a rotated client certificate after the poll boundary and completes an in-flight body', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const files = projectedTls()
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    const inFlight = await fetch(`${peer.url}/hold`)
    files.publish({ cert: 'renewed-client' })
    files.tick(29_999)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    files.tick(1)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
    peer.finish()
    expect(await inFlight.text()).toBe(fingerprint('console-bff'))
  })

  it('keeps the last good client identity for a broken or mismatched key, then recovers', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warning.mockRestore() })
    const files = projectedTls()
    const fetch = createObservedStateMtlsFetchFromFiles({ ...files, reloadIntervalSeconds: 2 })
    files.publish({ cert: 'renewed-client', key: Buffer.from('private-material-canary') })
    files.tick(1_999)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    expect(warning).not.toHaveBeenCalled()
    files.tick(1)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    expect(warning.mock.calls).toEqual([['Observed-state mTLS reload failed; keeping the last good material.']])
    files.publish({ cert: 'renewed-client', key: pem('console-bff.key') })
    files.tick(2_000)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    expect(warning).toHaveBeenCalledTimes(2)
    files.publish({ cert: 'renewed-client' })
    files.tick(2_000)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
  })

  for (const [direction, cert, keyStem] of [
    ['RSA cert + EC key', 'renewed-client', 'ec-client'],
    ['EC cert + RSA key', 'ec-client', 'renewed-client'],
  ]) {
    it(`keeps the primary leaf for ${direction}, then loads a matching RSA pair`, async ({ onTestFinished }) => {
      const peer = await startPeer('localhost')
      onTestFinished(peer.close)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      onTestFinished(() => { warning.mockRestore() })
      const files = projectedTls()
      const fetch = createObservedStateMtlsFetchFromFiles(files)
      files.publish({ cert, key: pem(`${keyStem}.key`) })
      files.tick()
      expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
      expect(warning.mock.calls).toEqual([['Observed-state mTLS reload failed; keeping the last good material.']])
      files.publish({ cert: 'renewed-client' })
      files.tick()
      expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
    })
  }

  for (const [algorithm, leaf] of [['secp256k1', 'k1-client'], ['DSA-2048', 'dsa-client']]) {
    it(`keeps the primary leaf when a replacement uses ${algorithm}`, async ({ onTestFinished }) => {
      const peer = await startPeer('localhost')
      onTestFinished(peer.close)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      onTestFinished(() => warning.mockRestore())
      const files = projectedTls()
      const fetch = createObservedStateMtlsFetchFromFiles(files)
      files.publish({ cert: leaf })
      files.tick()
      expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
      expect(warning.mock.calls).toEqual([['Observed-state mTLS reload failed; keeping the last good material.']])
      files.publish({ cert: 'renewed-client' })
      files.tick()
      expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
    })
  }

  it('does not require a supported TLS 1.3 curve at primary startup', () => {
    const files = projectedTls()
    files.publish({ cert: 'k1-client' })
    expect(() => createObservedStateMtlsFetchFromFiles(files)).not.toThrow()
  })

  it('starts the primary source with non-PEM text before the key', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const files = projectedTls()
    files.publish({ key: Buffer.concat([Buffer.from('Private key generated for the test fixture\n'), pem('console-bff.key')]) })
    expect(await (await createObservedStateMtlsFetchFromFiles(files)(peer.url)).text()).toBe(fingerprint('console-bff'))
  })

  it('starts the primary source with a key with leading EC PARAMETERS', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const files = projectedTls()
    const parameters = execFileSync('openssl', ['ecparam', '-name', 'prime256v1'])
    files.publish({ cert: 'ec-client', key: Buffer.concat([parameters, pem('ec-client.key')]) })
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('ec-client'))
  })

  it('names both client variables, never the path, on a mixed-algorithm startup pair', () => {
    const files = projectedTls()
    files.publish({ cert: 'renewed-client', key: pem('ec-client.key') })
    expect(() => createObservedStateMtlsFetchFromFiles(files)).toThrow(
      /^Invalid observed-state mTLS material in OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE or OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE\.$/,
    )
  })

  it('never replaces working material with an expired or future leaf or an all-expired trust bundle', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warning.mockRestore() })
    const files = projectedTls()
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    for (const cert of ['expired-client', 'future-client']) {
      files.publish({ cert })
      files.tick()
      expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    }
    files.publish({ ca: pem('expired-ca.crt') })
    files.tick()
    expect((await fetch(peer.url)).status).toBe(200)
    expect(warning).toHaveBeenCalledTimes(3)
    // One currently valid certificate keeps an overlap bundle usable.
    files.publish({ ca: Buffer.concat([pem('expired-ca.crt'), pem('trusted-ca.crt')]), cert: 'renewed-client' })
    files.tick()
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
    expect(warning).toHaveBeenCalledTimes(3)
  })

  it('names the variable, never the path, when startup material is invalid', () => {
    const files = projectedTls(Buffer.from('not a certificate'))
    expect(() => createObservedStateMtlsFetchFromFiles(files)).toThrow(/^Invalid observed-state mTLS material in OK_CONSOLE_OBSERVED_STATE_CA_FILE\.$/)
  })

  it('validates old pin + new CA during overlap and rejects the old leaf after cutover', async ({ onTestFinished }) => {
    const oldPeer = await startPeer('pinned-server')
    onTestFinished(oldPeer.close)
    const newPeer = await startPeer('renewed-server')
    onTestFinished(newPeer.close)
    const oldPin = pem('pinned-server.crt')
    const newCa = pem('rogue-ca.crt')
    const files = projectedTls(oldPin)
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    expect((await fetch(oldPeer.url)).status).toBe(200)
    await expect(fetch(newPeer.url)).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
    // Change only the pin file; the previously accepted client material is untouched.
    writeFileSync(files.caFile, Buffer.concat([oldPin, newCa]))
    files.tick()
    expect((await fetch(oldPeer.url)).status).toBe(200)
    expect((await fetch(newPeer.url)).status).toBe(200)
    await expect(fetch(`https://127.0.0.1:${newPeer.port}`)).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    writeFileSync(files.caFile, newCa)
    files.tick()
    expect((await fetch(newPeer.url)).status).toBe(200)
    await expect(fetch(oldPeer.url)).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  })

  it('rejects a partial pin bundle and keeps the previous trust boundary', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warning.mockRestore() })
    const files = projectedTls()
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    for (const ca of [
      Buffer.concat([pem('rogue-ca.crt'), Buffer.from('incomplete-certificate')]),
      Buffer.concat([pem('rogue-ca.crt'), Buffer.from('-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n')]),
      Buffer.alloc(0),
    ]) {
      writeFileSync(files.caFile, ca)
      files.tick()
      expect((await fetch(peer.url)).status).toBe(200)
    }
    expect(warning).toHaveBeenCalledTimes(3)
  })

  it('discards a successfully built context if the projection changes during load', async ({ onTestFinished }) => {
    const peer = await startPeer('localhost')
    onTestFinished(peer.close)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warning.mockRestore() })
    const files = projectedTls()
    const fetch = createObservedStateMtlsFetchFromFiles(files)
    files.publish({ cert: 'renewed-client' })
    const rotate = vi.mocked(openSync)
    const open = rotate.getMockImplementation()!
    rotate.mockImplementation((...args) => {
      const fd = open(...args)
      if (args[0] === files.privateKeyFile) {
        rotate.mockImplementation(open)
        files.publish({ cert: 'renewed-client' })
      }
      return fd
    })
    onTestFinished(() => { rotate.mockImplementation(open) })
    files.tick()
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('console-bff'))
    expect(warning).toHaveBeenCalledTimes(1)
    files.tick()
    expect(await (await fetch(peer.url)).text()).toBe(fingerprint('renewed-client'))
  })

  it('bounds the configured polling interval for both sources', () => {
    const primary = environment()
    const secondary = {
      ...primary, OK_CONSOLE_OK162_SECONDARY_URL: `https://localhost:${port + 1}/api/console-observed-state/v0alpha2`,
      OK_CONSOLE_OK162_SECONDARY_CA_FILE: primary.OK_CONSOLE_OBSERVED_STATE_CA_FILE,
      OK_CONSOLE_OK162_SECONDARY_CLIENT_CERT_FILE: primary.OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE,
      OK_CONSOLE_OK162_SECONDARY_CLIENT_KEY_FILE: primary.OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE,
    }
    const name = 'OK_CONSOLE_OBSERVED_STATE_TLS_RELOAD_INTERVAL_SECONDS'
    for (const invalid of ['', '0', '-1', '1.5', '1\n', '3601']) {
      expect(() => createObservedStateSource({ ...primary, [name]: invalid })).toThrow(name)
      expect(() => createOk162SecondarySource({ ...secondary, [name]: invalid })).toThrow(name)
    }
  })
})

it('gives every observed-state TLS fixture a wide validity margin', () => {
  const now = Date.now()
  for (const name of ['trusted-ca', 'rogue-ca', 'localhost', 'console-bff']) {
    const cert = new X509Certificate(readFileSync(join(root, name + '.crt')))
    expect(Date.parse(cert.validFrom), name).toBeLessThan(now - 3600000)
    expect(Date.parse(cert.validTo), name).toBeGreaterThan(now + 3600000)
  }
})

it('rejects generated healthy fixtures that lack the shared validity margin', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2080-01-01T00:00:00Z'))
  try { expect(() => issue('margin-invalid', 'trusted-ca', 'serverAuth', 'DNS:localhost')).toThrow('Healthy fixture lacks the required validity margin.') }
  finally { clock.mockRestore() }
})
