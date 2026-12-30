// @vitest-environment node
// UAM-3a (ADR-052 §16.3, D3): the Super Admin onboarding operations. Start, approve and disable need a fresh
// authentication; reject needs none; the actor is rechecked; service errors keep only their fixed reason code.
import { describe, expect, it, vi } from 'vitest'
import { IdentityError, LocalIdentity } from './localIdentity.mjs'

const context = { permissions: ['access.assign'], authorizationRevision: 'r1' }
function identity({ actor = { id: 'admin-1' }, verify = async () => {}, service = {} } = {}) {
  const onboarding = { start: vi.fn(async () => ({ code: 'okon_x' })), approve: vi.fn(async () => ({ state: 'Active' })), reject: vi.fn(async () => ({ state: 'Rejected' })),
    disable: vi.fn(async () => ({ state: 'DisablePending' })), ...service }
  const self = Object.assign(Object.create(LocalIdentity.prototype), {
    onboarding: () => onboarding, transaction: async (work) => work({}), actor: async () => actor, verifySecurityReauthentication: vi.fn(verify),
  })
  return { self, onboarding }
}
const run = (self, operation, input) => self.nativeOnboarding(operation, context, input, 'corr').then(() => 'OK', (error) => `${error.status} ${error.code ?? ''}`.trim())

describe('Native Access onboarding operations', () => {
  it.each(['start-native-onboarding', 'approve-native-onboarding', 'disable-native-access'])('%s needs a fresh authentication', async (operation) => {
    const { self, onboarding } = identity()
    expect(await run(self, operation, { clusterId: 'c', id: 'r' })).toBe('428 REAUTHENTICATION_REQUIRED')
    expect(await run(self, operation, { clusterId: 'c', id: 'r', reauthentication: { code: '123456' } })).toBe('428 REAUTHENTICATION_REQUIRED')
    expect(Object.values(onboarding).every(fn => fn.mock.calls.length === 0)).toBe(true)
    expect(await run(self, operation, { clusterId: 'c', id: 'r', reauthentication: { password: 'p', code: '123456' } })).toBe('OK')
    expect(self.verifySecurityReauthentication).toHaveBeenCalledWith(context, { password: 'p', code: '123456' }, 'corr', { relaxes: false })
  })

  it('a failed authentication stops before the service; the password never reaches it', async () => {
    const { self, onboarding } = identity({ verify: async () => { throw new IdentityError(401) } })
    expect(await run(self, 'start-native-onboarding', { clusterId: 'c', reauthentication: { password: 'wrong' } })).toBe('401')
    expect(onboarding.start).not.toHaveBeenCalled()
    const ok = identity()
    await run(ok.self, 'start-native-onboarding', { clusterId: 'c', audience: 'a', reauthentication: { password: 'p' } })
    expect(ok.onboarding.start.mock.calls[0][1]).toEqual({ clusterId: 'c', audience: 'a' })
  })

  it('reject needs no fresh authentication; a non-Super Admin is refused; service errors keep their code only', async () => {
    const { self, onboarding } = identity()
    expect(await run(self, 'reject-native-onboarding', { id: 'r' })).toBe('OK')
    expect(onboarding.reject).toHaveBeenCalledWith(expect.objectContaining({ id: 'admin-1' }), 'r', 'corr')
    expect(await run(identity({ actor: null }).self, 'reject-native-onboarding', { id: 'r' })).toBe('403')
    const failing = identity({ service: { approve: async () => { throw Object.assign(new Error('internal detail'), { status: 409, code: 'NOT_PENDING' }) } } })
    expect(await run(failing.self, 'approve-native-onboarding', { id: 'r', reauthentication: { password: 'p' } })).toBe('409 NOT_PENDING')
    const crashing = identity({ service: { disable: async () => { throw new Error('db down') } } })
    expect(await run(crashing.self, 'disable-native-access', { clusterId: 'c', reauthentication: { password: 'p' } })).toBe('503')
  })
})

describe('UAM-3a D5 dispatch', () => {
  it('assign-access with clusterIds goes to createMany; a single clusterId keeps the existing path', async () => {
    const access = { create: vi.fn(async () => ({ applied: true })), createMany: vi.fn(async () => ({ results: [] })) }
    const self = Object.assign(Object.create(LocalIdentity.prototype), { access: () => access, transaction: async (work) => work({}), actor: async () => ({ id: 'admin-1' }) })
    await self.assignments('assign-access', context, { clusterIds: ['a', 'b'] }, 'corr')
    await self.assignments('assign-access', context, { clusterId: 'a' }, 'corr')
    expect(access.createMany).toHaveBeenCalledTimes(1)
    expect(access.create).toHaveBeenCalledTimes(1)
  })
})
