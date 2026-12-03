// @vitest-environment node
import { it } from 'vitest'
import { runCases, runRunCase } from './fixtures/ok170-rehearsal/run-cases.mjs'

for (const id of runCases as string[]) it(id, () => runRunCase(id))
