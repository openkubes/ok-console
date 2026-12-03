// @vitest-environment node
import { it } from 'vitest'
import { api, cases, isolated } from './fixtures/ok170-rehearsal/checks-cases.mjs'

for (const { id, run } of cases) it(id, () => isolated((dir) => run(api, dir)))
