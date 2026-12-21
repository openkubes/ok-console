// @vitest-environment node

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

// okdev replays every migration on start. Migrations must replay only while no BFF (an audit writer) runs, so
// `up` and `init` must detect a running BFF before they touch PostgreSQL. A stub `docker` records every call.
const script = join(import.meta.dirname, 'okdev.sh')
let root: string
let state: string
let calls: string
let bff: ChildProcess | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'okdev-guard-'))
  state = join(root, 'state')
  calls = join(root, 'docker-calls')
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin', 'docker'), `#!/bin/sh\necho "$*" >> '${calls}'\nexit 1\n`)
  chmodSync(join(root, 'bin', 'docker'), 0o755)
  mkdirSync(join(state, 'identity'), { recursive: true })
  writeFileSync(join(state, '.okdev-state'), 'guardtest\n')
  writeFileSync(join(state, 'identity', 'bootstrap.json'), '{}')
})

afterEach(() => {
  bff?.kill()
  bff = undefined
  rmSync(root, { recursive: true, force: true })
})

const run = (command: string) => spawnSync('bash', [script, command], {
  encoding: 'utf8',
  timeout: 20_000,
  env: {
    HOME: root,
    PATH: `${join(root, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
    OKDEV_NAME: 'guardtest',
    OKDEV_STATE_DIR: state,
    OKDEV_NODE_BIN: dirname(process.execPath),
    OKDEV_PG_PORT: '55999',
    OKDEV_BFF_PORT: '55998',
  },
})
const dockerCalls = () => { try { return readFileSync(calls, 'utf8') } catch { return '' } }
const startBff = () => {
  bff = spawn('sleep', ['30'], { stdio: 'ignore' })
  writeFileSync(join(state, 'bff.pid'), `${bff.pid}\n`)
}

it('up with a running BFF returns before PostgreSQL or migrations are touched', () => {
  startBff()
  const result = run('up')
  expect(result.status).toBe(0)
  expect(result.stdout).toContain(`BFF already running (pid ${bff!.pid})`)
  expect(dockerCalls()).toBe('')
})

it('init with a running BFF refuses before PostgreSQL or migrations are touched', () => {
  startBff()
  const result = run('init')
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain('BFF is running')
  expect(dockerCalls()).toBe('')
})

it('up without a running BFF proceeds to PostgreSQL (the stub is reached)', () => {
  const result = run('up')
  expect(result.status).not.toBe(0)
  expect(dockerCalls()).not.toBe('')
})
