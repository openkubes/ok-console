// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { UNATTENDED_REASON, UnattendedBootstrapError, unattendedBootstrap } from './unattendedBootstrap.mjs'

const scope = { environmentId: 'e', tenantIds: ['t'] }
const files = (content) => vi.fn(async (path) => {
  const name = path.split('/').pop()
  if (!(name in content)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  return content[name]
})
const setup = ({ done = false, manage = vi.fn(async () => ({ user: { username: 'first-admin' } })), content } = {}) => {
  const log = vi.fn()
  const pool = { query: vi.fn(async () => ({ rows: [{ done }] })) }
  const readFile = files(content ?? { username: 'first-admin\n', password: 'correct horse battery staple\n' })
  return { log, pool, readFile, identity: { manage }, run: () => unattendedBootstrap({ identity: { manage }, pool, directory: '/run/b',
    scope, authorizationRevision: 'r1', host: 'console-0', readFile, log }) }
}

describe('unattended first administrator from the Helm existingSecret', () => {
  it('creates the first administrator once through the one-time initialize, as Bootstrap, with an audited reason', async () => {
    const t = setup()
    await expect(t.run()).resolves.toBe('created')
    expect(t.identity.manage).toHaveBeenCalledTimes(1)
    const [operation, context, input, correlation, detail] = t.identity.manage.mock.calls[0]
    expect(operation).toBe('initialize')
    expect(context).toEqual({ subject: { id: 'bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize'], authorizationRevision: 'r1' })
    // One trailing newline from tooling is removed; nothing else.
    expect(input).toEqual({ username: 'first-admin', password: 'correct horse battery staple' })
    expect(correlation).toMatch(/^bootstrap-secret-[0-9a-f-]{36}$/)
    expect(detail).toEqual({ reason: UNATTENDED_REASON, host: 'console-0' })
  })
  it('is a permanent no-op once initialized: no Secret read, no account change', async () => {
    const t = setup({ done: true })
    await expect(t.run()).resolves.toBe('initialized')
    expect(t.readFile).not.toHaveBeenCalled()
    expect(t.identity.manage).not.toHaveBeenCalled()
    expect(t.log).toHaveBeenCalledWith({ event: 'LOCAL_BOOTSTRAP_SECRET_IGNORED', reason: 'initialized' })
  })
  it('treats a concurrent initialization by another replica (409) as already initialized', async () => {
    const t = setup({ manage: vi.fn(async () => { throw Object.assign(new Error('conflict'), { status: 409 }) }) })
    await expect(t.run()).resolves.toBe('initialized')
  })
  it('refuses an incomplete Secret or rejected credentials with fixed messages that never contain the password', async () => {
    const password = 'correct horse battery staple'
    for (const t of [setup({ content: { username: 'first-admin' } }), setup({ content: { password } })]) {
      const error = await t.run().catch(e => e)
      expect(error).toBeInstanceOf(UnattendedBootstrapError)
      expect(error.message).toBe('The bootstrap Secret must contain the keys username and password.')
      expect(t.identity.manage).not.toHaveBeenCalled()
    }
    for (const [status, message] of [[400, /at least 15 characters/], [500, /could not be created/]]) {
      const t = setup({ manage: vi.fn(async () => { throw Object.assign(new Error(`db said ${password}`), { status }) }) })
      const error = await t.run().catch(e => e)
      expect(error).toBeInstanceOf(UnattendedBootstrapError)
      expect(error.message).toMatch(message)
      expect(error.message).not.toContain(password)
      expect(JSON.stringify(t.log.mock.calls)).not.toContain(password)
    }
  })
  it('fails closed when the installation state cannot be read', async () => {
    const t = setup()
    t.pool.query.mockRejectedValueOnce(new Error('unavailable'))
    await expect(t.run()).rejects.toThrow()
    expect(t.identity.manage).not.toHaveBeenCalled()
  })
})
