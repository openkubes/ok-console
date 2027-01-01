// @vitest-environment node
import { setImmediate } from 'node:timers/promises'
import { afterEach, it } from 'vitest'
import { phasesCases, runPhasesCase } from './fixtures/ok170-rehearsal/phases-cases.mjs'

afterEach(() => setImmediate())

for (const row of phasesCases) {
  // These cases run the real procedure fixture, including its kubectl subprocesses.
  it(row.id, () => runPhasesCase(row), ['uid', 'nonce'].includes(row.id) ? 15_000 : undefined)
}
