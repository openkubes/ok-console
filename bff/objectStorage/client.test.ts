// @vitest-environment node
// The client against a local HTTPS server with a test CA: verification on, refused with a foreign CA, signed admin
// requests, bounded responses and timeouts.
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { issueTestCertificate } from '../test-fixtures/certificates.mjs'
import { createRustfsClient, MAX_RESPONSE_BYTES, ObjectStorageRequestError } from './client.mjs'

const root = mkdtempSync(join(tmpdir(), 'ok-console-object-storage-'))
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' })
const file = (name: string) => join(root, name)
const CA_EXTENSIONS = 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n'
// Shared validity-margin fixtures (bff/test-fixtures/certificates.mjs); only the keys and requests come from openssl here.
function issue(name: string, issuer: string, extensions: string) {
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`)
  issueTestCertificate({ root, name, issuer, selfSigned: name === issuer, extensions })
}

let server: Server
let base: string
const seen: IncomingMessage[] = []
const KEYS = { accessKeyId: 'reader-test', secretAccessKey: 'reader-test-secret' }

beforeAll(async () => {
  issue('test-ca', 'test-ca', CA_EXTENSIONS)
  issue('foreign-ca', 'foreign-ca', CA_EXTENSIONS)
  issue('rustfs', 'test-ca', 'subjectAltName=DNS:rustfs-svc.object-storage.svc,IP:127.0.0.1\n')
  server = createServer({ key: readFileSync(file('rustfs.key')), cert: readFileSync(file('rustfs.crt')) }, (request, response) => {
    seen.push(request)
    if (request.url === '/health/ready') { response.writeHead(200); response.end(); return }
    if (request.url === '/slow') return
    if (request.url === '/huge') { response.writeHead(200); response.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 32)); return }
    if (request.url === '/denied') { response.writeHead(403); response.end('<Error/>'); return }
    if (request.url === '/broken') { response.writeHead(200); response.end('{'); return }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
})

const client = (options: Partial<Parameters<typeof createRustfsClient>[0]> = {}) => createRustfsClient({
  endpoint: base, ca: readFileSync(file('test-ca.crt'), 'utf8'), credentials: () => KEYS, ...options,
})

describe('RustFS client', () => {
  it('uses fixtures with a wide validity margin', () => {
    const now = Date.now()
    const cert = new X509Certificate(readFileSync(file('rustfs.crt')))
    expect(Date.parse(cert.validFrom)).toBeLessThan(now - 3600000)
    expect(Date.parse(cert.validTo)).toBeGreaterThan(now + 3600000)
  })

  it('verifies the server against the configured CA and signs admin requests', async () => {
    seen.length = 0
    await expect(client().getJson('/rustfs/admin/v3/info')).resolves.toEqual({ ok: true })
    const headers = seen[0].headers
    expect(seen[0].method).toBe('GET')
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=reader-test\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    expect(headers['x-amz-content-sha256']).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(JSON.stringify(headers)).not.toContain(KEYS.secretAccessKey)
  })

  it('sends health probes unsigned', async () => {
    seen.length = 0
    await expect(client().get('/health/ready', { signed: false })).resolves.toMatchObject({ status: 200 })
    expect(seen[0].headers.authorization).toBeUndefined()
  })

  it('verifies the TLS name it is given (port-forwarded development) and refuses a name the certificate lacks', async () => {
    const forwarded = base
    await expect(client({ endpoint: forwarded, serverName: 'rustfs-svc.object-storage.svc' }).get('/health/ready', { signed: false })).resolves.toMatchObject({ status: 200 })
    await expect(client({ endpoint: forwarded, serverName: 'other.example.test' }).get('/health/ready', { signed: false }))
      .rejects.toMatchObject({ reason: 'TLS' })
  })

  it('refuses a server that the configured CA did not issue', async () => {
    await expect(client({ ca: readFileSync(file('foreign-ca.crt'), 'utf8') }).get('/health/ready', { signed: false }))
      .rejects.toMatchObject({ name: 'ObjectStorageRequestError', reason: 'TLS' })
  })

  it('refuses plain http and a missing CA', () => {
    expect(() => createRustfsClient({ endpoint: base.replace('https', 'http'), ca: 'x', credentials: () => KEYS })).toThrow(/https/)
    expect(() => createRustfsClient({ endpoint: base, ca: '', credentials: () => KEYS })).toThrow(/CA/)
  })

  it('maps denials, invalid JSON, oversized responses, timeouts and unreachable endpoints', async () => {
    await expect(client().getJson('/denied')).rejects.toMatchObject({ reason: 'DENIED', status: 403 })
    await expect(client().getJson('/broken')).rejects.toMatchObject({ reason: 'INVALID_RESPONSE' })
    await expect(client().getJson('/huge')).rejects.toMatchObject({ reason: 'INVALID_RESPONSE' })
    await expect(client({ timeoutMs: 200 }).getJson('/slow')).rejects.toMatchObject({ reason: 'TIMEOUT' })
    await expect(client({ endpoint: 'https://127.0.0.1:1' }).getJson('/x')).rejects.toBeInstanceOf(ObjectStorageRequestError)
  })
})
