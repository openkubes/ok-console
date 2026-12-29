// @vitest-environment node
// The served enrollment installer as a real process (v1.2.6 G5): a Console at the chart's default `localhost` origin reaches
// the Local administrator prompt, and every failure names its step without credential detail.
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isLoopbackOrigin, LocalIdentityClient, loopbackLookup } from '../cli/localIdentityTransport.mjs'

const INSTALLER = new URL('./install.mjs', import.meta.url).pathname
const INTENT = '0f0e0d0c-0b0a-4908-8706-050403020100'
const CLUSTER_UID = '11111111-2222-4333-8444-555555555555'
let root: string, server: Server, port: number, cert: string
let plan: unknown = null
const requests: string[] = []

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'openkubes-installer-test-'))
  cert = join(root, 'console.crt')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', join(root, 'console.key'), '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
  { stdio: 'ignore' })
  // A kubectl stand-in: the cluster identity and an absent observer Secret; nothing else is reached in these tests.
  writeFileSync(join(root, 'kubectl'), `#!/bin/sh\ncase "$*" in *kube-system*) printf '%s' '${CLUSTER_UID}';; esac\n`)
  chmodSync(join(root, 'kubectl'), 0o755)
  server = createServer({ key: readFileSync(join(root, 'console.key')), cert: readFileSync(cert) }, (request, response) => {
    requests.push(`${request.method} ${request.url}`)
    if (request.url === '/api/console/v0/enrollment/terminal' && plan !== null) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(typeof plan === 'string' ? plan : JSON.stringify(plan))
    } else response.writeHead(204).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
})

const run = (origin: string) => new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve, reject) => {
  const child = spawn(process.execPath, [INSTALLER, '--origin', origin, '--intent', INTENT, '--context', 'lab'], {
    env: { PATH: `${root}:${process.env.PATH}`, NODE_EXTRA_CA_CERTS: cert, HOME: root, TMPDIR: root }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('installer timeout')) }, 20_000)
  child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
})
const localPlan = { authentication: 'Local', hostname: '172.18.0.4', clusterName: 'lab-pull', expectedClusterUid: CLUSTER_UID, namespace: 'lab-pull',
  environmentId: 'env', tenantId: 'platform', clientIdentity: 'spiffe://lab.test/console', clientCa: 'ca', ingressPeers: [], workloadInventory: [],
  chart: { archive: 'https://127.0.0.1:1/producer-0.9.0.tgz', sha256: '0'.repeat(64), image: 'example/producer@sha256:' + '0'.repeat(64) } }

describe('enrollment installer (v1.2.6 G5 Pull)', () => {
  it('a Local Pull enrollment at https://localhost reaches the administrator prompt (it stopped before it on v1.2.5)', async () => {
    plan = localPlan
    const result = await run(`https://localhost:${port}`)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('Installing read-only observations for lab-pull')
    // Without an attended terminal the prompt itself refuses: the step is named, the old opaque message is gone.
    expect(result.stderr.trim()).toBe('Enrollment failed during the Local administrator sign-in step. No further detail is shown to protect credentials.')
    expect(result.stderr).not.toContain('during installation or authentication')
  })

  it('an unexpected failure names the step without detail: an unreadable enrollment plan', async () => {
    plan = 'not json'
    const result = await run(`https://localhost:${port}`)
    expect(result.code).toBe(1)
    expect(result.stderr.trim()).toBe('Enrollment failed during the enrollment request step. No further detail is shown to protect credentials.')
    expect(result.stderr).not.toMatch(/JSON|token|position/i)
  })

  it('Local administrator sign-in is offered only at loopback origins; others get an actionable refusal before any cluster step', () => {
    for (const origin of ['https://localhost:8443', 'https://127.0.0.1:18443', 'https://[::1]:8443']) expect(isLoopbackOrigin(origin), origin).toBe(true)
    for (const origin of ['https://console.example.com', 'https://localhost.example.com', 'http://localhost:8443', 'https://localhost:8443/x',
      'https://user:pw@localhost:8443', 'https://127.0.0.2:8443', 'not a url']) expect(isLoopbackOrigin(origin), origin).toBe(false)
    expect(readFileSync(INSTALLER, 'utf8')).toMatch(/plan\.authentication === 'Local' && !plan\.outboundUrl && !isLoopbackOrigin\(origin\.origin\)[^]*stage = 'cluster identity'/)
  })

  it('the Local identity client connects to `localhost` only through the loopback interface, never through name resolution', async () => {
    const all = await new Promise(resolve => loopbackLookup('localhost', { all: true }, (_error: unknown, addresses: unknown) => resolve(addresses)))
    expect(all).toEqual([{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
    const single = await new Promise(resolve => loopbackLookup('localhost', {}, (_error: unknown, address: unknown, family: unknown) => resolve([address, family])))
    expect(single).toEqual(['127.0.0.1', 4])
    // A real TLS request: the name `localhost` is verified against the certificate, the socket goes to 127.0.0.1.
    plan = null
    const before = requests.length
    const client = new LocalIdentityClient({ origin: `https://localhost:${port}`, ca: readFileSync(cert) })
    await expect(client.request('/api/console/v0/local-identity/probe')).resolves.toEqual({})
    expect(requests.slice(before)).toEqual(['GET /api/console/v0/local-identity/probe'])
    for (const origin of ['https://console.example.com', 'https://localhost.example.com']) expect(() => new LocalIdentityClient({ origin })).toThrow()
  })
})
