// Disposable PostgreSQL and a separate frontend build. Provider calls are mocked by default.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { prepareDatabase, prepareWorkspace } from './workspace.mjs'
import { startSupervisedDatabase } from './recovery.mjs'
import { loadPrivateRuntime } from './private-runtime.mjs'

process.umask(0o077)
const localRuntime = process.env.OKAI_TEST_LOCAL === '1'
const workloadEvaluation = process.env.OKAI_WP03_LOCAL_EVALUATION === 'recorded'
if (localRuntime && (process.env.OKAI_ADR021_URL || process.env.OKAI_ADR021_OPENAPI)) {
  throw new Error('Use the public mock tests for the ADR-021 Profile B fixture.')
}
const root = await mkdtemp('/tmp/okai-test.')
const controller = new AbortController()
const { signal } = controller
const deadline = setTimeout(() => controller.abort(new Error('Functional suite deadline exceeded.')), 240_000)
deadline.unref()
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort())
let postgres

async function run(args, env) {
  const child = spawn(process.execPath, args, { env, signal, stdio: 'inherit' })
  const [code] = await once(child, 'exit')
  if (code !== 0) throw new Error('Functional suite failed.')
}

try {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise((resolve) => reservation.close(resolve))
  const fixture = await prepareWorkspace(root, { port })
  signal.throwIfAborted()
  postgres = await startSupervisedDatabase(root, fixture)
  await prepareDatabase(root, fixture, postgres, signal)
  const assets = join(root, 'web')
  const privateRuntime = localRuntime ? await loadPrivateRuntime() : undefined
  const env = { ...process.env, OKAI_FUNCTIONAL_DIRECTORY: fixture.directory,
    OKAI_FUNCTIONAL_TEST_STATIC_ROOT: assets }
  await run(['node_modules/vite/bin/vite.js', 'build', '--mode', 'okai-fixture', '--outDir', assets],
    { ...env, VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'oidc', VITE_CONSOLE_PUBLIC_DEMO: 'false',
      VITE_OKAI_WP06_FIXTURE: env.OKAI_WP06_INTEGRATION_HELPER ? 'true' : 'false',
      VITE_OKAI_POLICY_SHA256: privateRuntime?.POD_STATUS_POLICY.sha256 ?? '' })
  const selection = env.OKAI_WP06_INTEGRATION_HELPER
    ? ['maintained.okai.ts', '--grep', 'live Kind cluster selection', '--project=desktop']
    : workloadEvaluation ? ['maintained.okai.ts', '--grep', 'recorded workload evaluation']
    : localRuntime ? ['maintained.okai.ts', '--grep', 'private local']
      : ['maintained.okai.ts', 'functional-tls.okai.ts', '--grep-invert', 'private local|recorded workload evaluation']
  await run(['node_modules/@playwright/test/cli.js', 'test', '-c', 'playwright.okai.config.ts',
    ...selection, '--output', join(root, 'browser')], env)
} catch {
  console.error('Functional integration failed. Check the reported test or local fixture prerequisites.')
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  await postgres?.stop()
  await rm(root, { recursive: true })
}
