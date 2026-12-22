// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('runs each PostgreSQL suite once, only in the serial selection', () => {
  const root = new URL('../', import.meta.url)
  const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  const bff = new URL('bff/', root)
  const postgresSuites = readdirSync(bff, { recursive: true })
    .filter(path => /\.test\.(?:ts|mjs)$/.test(path))
    .filter(path => readFileSync(new URL(path, bff), 'utf8').includes('process.env.OK_CONSOLE_TEST_POSTGRES_URL'))
    .map(path => `bff/${path}`)
  const serial = scripts['test:postgres'].split(/\s+/)
  const parallelExcludes = [...scripts['test:non-postgres'].matchAll(/--exclude\s+(\S+)/g)]
    .map(([, path]) => path)

  expect(postgresSuites).not.toHaveLength(0)
  expect(serial.slice(0, 3)).toEqual(['vitest', 'run', '--no-file-parallelism'])
  expect(serial.slice(3).sort()).toEqual(postgresSuites.sort())
  for (const suite of postgresSuites) {
    expect(parallelExcludes, `parallel selection must exclude ${suite}`).toContain(suite)
  }
})
