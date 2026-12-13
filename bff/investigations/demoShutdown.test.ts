// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'

const launcher = new URL('../../scripts/okai-functional/demo.mjs', import.meta.url)

it.each(['SIGINT', 'SIGTERM'])('handles repeated %s until demo cleanup finishes', (name) => {
  const child = `
    import assert from 'node:assert/strict'
    import { once } from 'node:events'
    import { setTimeout as delay } from 'node:timers/promises'
    import { withShutdownSignal } from ${JSON.stringify(launcher.href)}

    const name = ${JSON.stringify(name)}
    const before = process.listenerCount(name)
    await withShutdownSignal(async (signal) => {
      const interrupted = once(signal, 'abort')
      const deadline = setTimeout(() => assert.fail('The first signal did not reach the launcher'), 1_000)
      try {
        process.kill(process.pid, name)
        await interrupted
      } finally {
        clearTimeout(deadline)
      }
      assert.equal(process.listenerCount(name), before + 1)
      process.kill(process.pid, name)
      await delay(100)
      assert.equal(signal.aborted, true)
    })
    assert.equal(process.listenerCount(name), before)
    console.log('cleanup completed')
  `
  expect(execFileSync(process.execPath, ['--input-type=module', '--eval', child], {
    encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()).toBe('cleanup completed')
})
