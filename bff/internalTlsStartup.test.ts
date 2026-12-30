// @vitest-environment node
// Console startup refuses internal TLS material whose leaf does not match its key or chain to ca.crt (v1.2.7).
import { execFileSync, spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createConsoleServer } from './server.mjs'
import { issueTestCertificate } from './test-fixtures/certificates.mjs'

const root = mkdtempSync(join(tmpdir(), 'internal-tls-'))
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' })
// Shared validity-margin fixtures (bff/test-fixtures/certificates.mjs); only the keys and requests come from openssl here.
for (const ca of ['ca', 'other-ca']) {
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${ca}.key`, '-out', `${ca}.csr`, '-subj', `/CN=${ca}`)
  issueTestCertificate({ root, name: ca, issuer: ca, selfSigned: true, extensions: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' })
}
openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=qa-console')
issueTestCertificate({ root, name: 'leaf', issuer: 'ca', extensions: 'subjectAltName=DNS:qa-console.okc.svc\n' })
const file = (name: string) => join(root, name)

const compose = (tls: Record<string, string>) => {
  const close = vi.fn()
  const origin = 'https://console.example.test'
  const started = createConsoleServer({
    env: { NODE_ENV: 'production', OK_CONSOLE_PROFILE: 'ok-kubernetes-dev', OK_CONSOLE_ORIGIN: origin,
      OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'provider', OK_CONSOLE_SESSION_EPOCH: 'epoch',
      OK_CONSOLE_DEPLOYMENT_POLICY: 'observed-read-only',
      OK_CONSOLE_OBSERVED_STATE_URL: 'https://state.example.test/api/console-observed-state/v0alpha2',
      OK_CONSOLE_OBSERVED_STATE_CA_FILE: file('ca.crt'), OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: file('leaf.crt'),
      OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: file('leaf.key'), ...tls },
    serverFactory: createServer, sourceFactory: () => ({ readSnapshot: vi.fn() }),
    sessionRuntimeFactory: async () => ({ mode: 'postgres', expectedOrigin: origin, authorizer: vi.fn(), close }),
  })
  return { started, close }
}

describe('Console startup validates the internal PKI it serves', () => {
  it('uses fixtures that are valid now with the shared margin', () => {
    const now = Date.now()
    for (const name of ['ca', 'other-ca', 'leaf']) {
      const cert = new X509Certificate(readFileSync(file(`${name}.crt`)))
      expect(Date.parse(cert.validFrom), name).toBeLessThan(now - 3600000)
      expect(Date.parse(cert.validTo), name).toBeGreaterThan(now + 3600000)
    }
  })

  const pair = { OK_CONSOLE_LOCAL_TLS_CERT_FILE: file('leaf.crt'), OK_CONSOLE_LOCAL_TLS_KEY_FILE: file('leaf.key') }

  it('starts with a leaf that matches its key and chains to ca.crt', async () => {
    const { started } = compose({ ...pair, OK_CONSOLE_LOCAL_TLS_CA_FILE: file('ca.crt'), OK_CONSOLE_INTERNAL_TLS_NAMES: '{"dns":["qa-console.okc.svc"],"ips":[]}' })
    const runtime = await started
    expect(runtime.server).toBeDefined()
    await runtime.close?.()
  })

  it.each([
    ['a foreign CA', { OK_CONSOLE_LOCAL_TLS_CA_FILE: file('other-ca.crt') }, /CHAIN_NOT_TO_CA/],
    ['a foreign key', { OK_CONSOLE_LOCAL_TLS_KEY_FILE: file('other-ca.key'), OK_CONSOLE_LOCAL_TLS_CA_FILE: file('ca.crt') }, /KEY_MISMATCH/],
    ['a required name it does not cover', { OK_CONSOLE_LOCAL_TLS_CA_FILE: file('ca.crt'),
      OK_CONSOLE_INTERNAL_TLS_NAMES: '{"dns":["qa-console.okc.svc","direct.example.test"],"ips":[]}' }, /NAME_NOT_COVERED direct.example.test/],
    ['an empty name set', { OK_CONSOLE_LOCAL_TLS_CA_FILE: file('ca.crt'), OK_CONSOLE_INTERNAL_TLS_NAMES: '' }, /internal TLS names must be/],
  ])('refuses to start with %s and releases the session runtime', async (_, change, reason) => {
    const { started, close } = compose({ ...pair, ...change })
    await expect(started).rejects.toThrow(reason)
    expect(close).toHaveBeenCalled()
  })
})

describe('TLS preflight requires the candidate names (no false PASS)', () => {
  const env = { ...process.env, OK_CONSOLE_LOCAL_TLS_CERT_FILE: file('leaf.crt'), OK_CONSOLE_LOCAL_TLS_KEY_FILE: file('leaf.key'),
    OK_CONSOLE_LOCAL_TLS_CA_FILE: file('ca.crt') }
  const preflight = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'internalTls.mjs'), ...args], { encoding: 'utf8', env })

  it('passes when the material covers the candidate names', () => {
    const run = preflight('--expect-names', '{"dns":["qa-console.okc.svc"],"ips":[]}')
    expect(run.stdout).toMatch(/^PASS/)
    expect(run.status).toBe(0)
  })

  it.each([
    ['a name the material does not cover', ['--expect-names', '{"dns":["qa-console.okc.svc","wrong.example.test"],"ips":[]}'], /NAME_NOT_COVERED wrong.example.test/],
    ['an empty argument (failed extraction)', ['--expect-names', ''], /internal TLS names must be/],
    ['a missing argument', ['--expect-names'], /internal TLS names must be/],
    ['an empty object', ['--expect-names', '{}'], /internal TLS names must be/],
    ['an empty name list', ['--expect-names', '{"dns":[],"ips":[]}'], /internal TLS names must be/],
    ['a set without the Service name', ['--expect-names', '{"dns":["console.example.test"],"ips":[]}'], /internal TLS names must be/],
    ['invalid JSON', ['--expect-names', '{dns'], /internal TLS names must be/],
    ['an empty name', ['--expect-names', '{"dns":["qa-console.okc.svc",""],"ips":[]}'], /internal TLS names must be/],
  ])('fails on %s', (_, args, reason) => {
    const run = preflight(...args)
    expect(run.stdout).toMatch(/^FAIL/)
    expect(run.stdout).toMatch(reason)
    expect(run.status).toBe(1)
  })
})
