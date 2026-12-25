// Standalone launcher. This never runs in the standard Console entry point.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { launchTrustedChromium } from '../browser-trust.mjs'
import { demoCookies } from '../demo.mjs'
import { startSupervisedDatabase } from '../recovery.mjs'
import { close, createFunctionalBff, listen } from '../server.mjs'
import { prepareDatabase, prepareWorkspace } from '../workspace.mjs'
import { localTurn } from './boundary.mjs'

process.umask(0o077)
const { WP15_AI: directory, WP15_PYTHON: python, WP15_BRIDGE_DIR, WP02_CORE, PATH, HOME } = process.env
const smoke = ['--smoke', '--context', '--limits'].includes(process.argv[2])
if (!directory || !isAbsolute(directory) || directory.includes(':') || !python || !WP15_BRIDGE_DIR || !WP02_CORE || (!smoke && process.argv[2] !== '--interactive')) {
  throw new Error('Supply the isolated WP15 paths and select --interactive or --smoke.')
}
const git = (...args) => execFileSync('git', args, { cwd: directory, timeout: 5000 }).toString().trim()
if (git('rev-parse', 'HEAD^{tree}') !== 'd1db11218dcc6055552405e3bbd7dcdf148c27cb' || git('status', '--porcelain')) {
  throw new Error('Expected the clean reviewed OKAI tree.')
}
execFileSync('shasum', ['-c', join(directory, 'facade/core.sha256')], { cwd: join(WP02_CORE, '..'), timeout: 5000 })
const env = { HOME, PATH, WP15_BRIDGE_DIR, WP02_CORE, WP02_NODE: process.execPath,
  PYTHONPATH: ['facade', 'facade/tests', 'facade/development'].map(p => join(directory, p)).join(':') }

async function port() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

const root = await mkdtemp('/tmp/okai-wp15-')
const abort = new AbortController()
const { signal } = abort
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => abort.abort())
const timer = setTimeout(() => abort.abort(), smoke ? 210000 : 60 * 60000)
let database, runtime, browser, stop
try {
  const web = join(root, 'web')
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'okai-fixture', '--outDir', web],
    { timeout: 60000, env: { HOME, PATH, VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'oidc',
      VITE_CONSOLE_PUBLIC_DEMO: 'false', VITE_WP15_LOCAL: 'true' } })
  const fixture = await prepareWorkspace(root, { port: await port() })
  database = await startSupervisedDatabase(root, fixture)
  await prepareDatabase(root, fixture, database, signal)
  runtime = await createFunctionalBff({ directory: fixture.directory, port: await port(), staticRoot: pathToFileURL(web + '/') })
  const session = await runtime.issueFixtureSession()
  // Server-owned pilot eligibility is fixed to this fixture. The test can only withdraw it.
  let allowed = true
  const scope = {
    get allowed() { return allowed },
    set allowed(value) {
      allowed = value === true
      // Retire synchronously even if eligibility returns between two browser checks.
      if (!allowed) void stop?.()
    }
  }
  stop = localTurn(runtime, session, { python, directory, env, permitted: () => scope.allowed })
  await listen(runtime)
  browser = await launchTrustedChromium(chromium, runtime.certificate, { headless: smoke, viewport: smoke ? { width: 1440, height: 980 } : null })
  const context = browser.context
  await context.route('**/*', route => new URL(route.request().url()).origin === runtime.origin ? route.continue() : route.abort())
  await context.addCookies(demoCookies(session))
  const [page] = context.pages()
  page.on('close', () => abort.abort())
  page.on('pageerror', e => console.error('Browser error', e.name))
  await page.goto(runtime.origin + '/#/ask-okai')
  await page.getByRole('button', { name: 'Ask OK AI', exact: true }).waitFor({ timeout: 15000 })
  console.log('READY', runtime.origin, 'Ask OK AI', smoke ? 'smoke' : 'interactive')
  if (smoke) {
    page.setDefaultTimeout(15000)
    const test = process.argv[2] === '--smoke' ? await import('./smoke.mjs')
      : process.argv[2] === '--context' ? await import('./checkpoint.mjs') : await import('./limits.mjs')
    await test.run({ page, scope, runtime, session })
  }
  else {
    await page.bringToFront()
    await delay(60 * 60000, null, { signal }).catch(() => {})
  }
} finally {
  clearTimeout(timer)
  try {
    await stop?.()
    await browser?.close()
  } finally {
    try { if (runtime) await close(runtime) } finally {
      await database?.stop()
      await rm(root, { recursive: true, force: true })
      console.log('Temporary fixture closed.')
    }
  }
}
