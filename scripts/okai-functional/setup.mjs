import { execFileSync } from 'node:child_process'
import { setupPrivateRuntime } from './private-runtime.mjs'

const { OKAI_CHECKOUT, OKAI_RUNTIME_REF } = process.env
if (OKAI_RUNTIME_REF && !OKAI_CHECKOUT) throw new Error('OKAI_RUNTIME_REF requires OKAI_CHECKOUT.')
execFileSync('pnpm', ['install', '--frozen-lockfile'], { stdio: 'inherit', timeout: 180_000 })
execFileSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'install', 'chromium'], {
  stdio: 'inherit', timeout: 180_000,
})
if (OKAI_CHECKOUT) {
  console.log('Private OKAI runtime pinned at ' + await setupPrivateRuntime(OKAI_CHECKOUT, OKAI_RUNTIME_REF))
}
