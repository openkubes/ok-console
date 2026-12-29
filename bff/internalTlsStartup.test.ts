// @vitest-environment node
// Console startup refuses internal TLS material whose leaf does not match its key or chain to ca.crt (v1.2.7).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createConsoleServer } from './server.mjs'

const root = mkdtempSync(join(tmpdir(), 'internal-tls-'))
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' })
for (const ca of ['ca', 'other-ca']) {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${ca}.key`, '-out', `${ca}.crt`, '-subj', `/CN=${ca}`, '-days', '2')
}
writeFileSync(join(root, 'leaf.ext'), 'subjectAltName=DNS:qa-console.okc.svc\n')
openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=qa-console')
openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '2', '-days', '2',
  '-out', 'leaf.crt', '-extfile', 'leaf.ext')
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
  ])('refuses to start with %s and releases the session runtime', async (_, change, reason) => {
    const { started, close } = compose({ ...pair, ...change })
    await expect(started).rejects.toThrow(reason)
    expect(close).toHaveBeenCalled()
  })
})
