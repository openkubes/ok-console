import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { chromium, expect, test } from '@playwright/test'
import { launchTrustedChromium } from '../../scripts/okai-functional/browser-trust.mjs'

test('Chromium accepts only the trusted leaf and still validates SAN and expiration', async () => {
  const directory = await mkdtemp('/tmp/okai-tls-test.')
  async function issue(name: string, san = '127.0.0.1', options: { issuer?: string, key?: string, expired?: boolean } = {}) {
    const key = options.key ?? join(directory, name + '.key')
    const csr = join(directory, name + '.csr')
    const cert = join(directory, name + '.pem')
    execFileSync('openssl', ['req', '-new', ...(options.key ? ['-key', key] : ['-newkey', 'rsa:2048', '-nodes', '-keyout', key]),
      '-subj', '/CN=OKAI Functional Fixture', '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'subjectAltName=IP:' + san, '-out', csr], { stdio: 'ignore' })
    const signer = options.issuer ? ['-CA', join(directory, 'issuer.pem'), '-CAkey', options.issuer] : ['-signkey', key]
    execFileSync('openssl', ['x509', '-req', '-in', csr, ...signer, '-copy_extensions', 'copy', '-days', '1',
      ...(options.expired ? ['-not_before', '20200101000000Z', '-not_after', '20200102000000Z'] : []), '-out', cert], { stdio: 'ignore' })
    return { cert: await readFile(cert), key: await readFile(key), keyPath: key }
  }
  try {
    const issuer = join(directory, 'issuer.key')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Foreign CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-days', '1', '-keyout', issuer, '-out', join(directory, 'issuer.pem')], { stdio: 'ignore' })
    const exact = await issue('trusted')
    const foreign = await issue('foreign', '127.0.0.1', { key: exact.keyPath, issuer })
    const substituted = await issue('substitute')
    const wrongSan = await issue('wrong-san', '127.0.0.2')
    const expired = await issue('expired', '127.0.0.1', { expired: true })
    for (const [presented, trust, rejection] of [
      [exact, exact, ''],
      [foreign, exact, 'ERR_CERT_AUTHORITY_INVALID'],
      [substituted, exact, 'ERR_CERT_AUTHORITY_INVALID'],
      [wrongSan, wrongSan, 'ERR_CERT_COMMON_NAME_INVALID'],
      [expired, expired, 'ERR_CERT_DATE_INVALID'],
    ] as const) {
      let received = 0
      const server = createServer(presented, (_, response) => { received += 1; response.end('trusted') })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing TLS test listener.')
      let browser
      try {
        browser = await launchTrustedChromium(chromium, trust.cert, { headless: true })
        const reply = browser.context.pages()[0].goto('https://127.0.0.1:' + address.port)
        if (rejection) {
          await expect(reply).rejects.toThrow(rejection)
          expect(received).toBe(0)
        } else {
          expect((await reply)?.status()).toBe(200)
          expect(received).toBeGreaterThan(0)
        }
      } finally {
        await browser?.close()
        server.closeAllConnections()
        await new Promise<void>((done) => server.close(() => done()))
      }
    }
  } finally { await rm(directory, { recursive: true }) }
})
