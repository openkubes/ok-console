// @vitest-environment node
import { it } from 'vitest'
import { phasesCases, runPhasesCase } from './fixtures/ok170-rehearsal/phases-cases.mjs'

for (const row of phasesCases) it(row.id, () => runPhasesCase(row))
