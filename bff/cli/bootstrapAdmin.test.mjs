// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BootstrapAdminError, bootstrapAdmin, parseArguments } from './bootstrapAdmin.mjs'

describe('attended bootstrap-admin', () => {
  it('requires exactly --reason and refuses credential flags', () => {
    expect(parseArguments(['--reason', ' Initial installation '])).toEqual({ reason: 'Initial installation' })
    for (const args of [[], ['--reason'], ['--reason', ''], ['--reason', 'ab'], ['--reason', 'x'.repeat(257)], ['--reason', 'line\nbreak'],
      ['--password', 'secret value 123'], ['--reason', 'Initial', '--password', 'secret value 123'], ['--username', 'admin']]) {
      expect(() => parseArguments(args), JSON.stringify(args)).toThrow(BootstrapAdminError)
    }
  })
  it('refuses without an attended terminal before connecting or prompting', async () => {
    const poolFactory = vi.fn()
    const prompt = vi.fn()
    for (const [stdin, stdout] of [[{ isTTY: false }, { isTTY: true }], [{ isTTY: true }, { isTTY: false }], [{}, {}]]) {
      await expect(bootstrapAdmin(['--reason', 'Initial installation'], { stdin, stdout, prompt, poolFactory, env: {} }))
        .rejects.toThrow('An attended terminal is required')
    }
    expect(poolFactory).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
  })
  it('refuses before prompting when an administrator exists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bootstrap-admin-'))
    try {
      const urlFile = join(directory, 'database')
      await writeFile(urlFile, 'postgresql://runtime:disposable@127.0.0.1:5432/console', { mode: 0o600 })
      const pool = { query: vi.fn(async () => ({ rows: [{ done: true }] })), end: vi.fn(async () => {}) }
      const prompt = vi.fn()
      const env = { OK_CONSOLE_ENVIRONMENT_ID: 'e', OK_CONSOLE_TENANT_ID: 't', OK_CONSOLE_AUTHORIZATION_REVISION: 'r',
        OK_CONSOLE_POSTGRES_URL_FILE: urlFile, OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true' }
      await expect(bootstrapAdmin(['--reason', 'Initial installation'], { stdin: { isTTY: true }, stdout: { isTTY: true }, prompt, poolFactory: () => pool, env }))
        .rejects.toThrow('already exists')
      expect(prompt).not.toHaveBeenCalled()
      expect(pool.end).toHaveBeenCalled()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
