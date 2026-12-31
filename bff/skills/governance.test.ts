// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { apiVersion } from '../../contracts/skills/v0alpha1'
import { createSkills, Refusal } from './governance'
import { fixtureDependencies } from './fixture.mjs'

const setup = async () => {
  const deps = fixtureDependencies()
  const service = await createSkills(deps)
  const { pin, targets } = await service.catalog()
  const operation = { apiVersion, skill: pin, target: targets[0], origin: 'manual' }
  return { deps, service, targets, operation }
}

describe('OK-270 read-only skill boundary', () => {
  it('pins qualified bytes and rejects a different definition even at the same version', async () => {
    const deps = fixtureDependencies()
    await expect(createSkills({ ...deps, source: { ...deps.source, bytes: deps.source.bytes + ' ' } })).rejects.toThrow(Refusal)
  })
  it.each([{ effect: 'ChangesState' }, { version: 1 }, { access: { verb: 'patch', resource: 'apps/deployments' } },
    { inputs: { namespace: 'string' } }, { diagnostic: 'arbitrary' }, { steps: [] }, { verification: {} }])(
    'rejects unsupported semantics even with a matching digest %j', async patch => {
      const deps = fixtureDependencies()
      const bytes = JSON.stringify({ ...JSON.parse(deps.source.bytes), ...patch })
      const digest = createHash('sha256').update(bytes).digest('hex')
      await expect(createSkills({ ...deps, source: { ...deps.source, bytes }, qualification: { ...deps.qualification, digest } })).rejects.toThrow(Refusal)
    })
  it('returns the same finding and binding for manual and recommended inputs', async () => {
    const { service, operation, targets } = await setup()
    const first = await service.run(operation)
    const second = await service.run({ ...operation, origin: 'recommendation' })
    expect(first).toMatchObject({ outcome: 'mismatch', evidence: { available: 1, desired: 3 } })
    expect(second.evidence).toEqual(first.evidence)
    expect(second.runId).not.toEqual(first.runId)
    expect(await service.run({ ...operation, target: targets[1] })).toMatchObject({ outcome: 'matched' })
    expect(await service.run({ ...operation, target: targets[2] })).toMatchObject({ outcome: 'unknown', reason: 'stale' })
  })
  it('denies scope expansion, identity injection, automation and version drift before reading', async () => {
    const { deps, operation } = await setup()
    const investigate = vi.fn(deps.investigate)
    const service = await createSkills({ ...deps, investigate })
    for (const patch of [{ origin: 'policy' }, { subject: 'admin' }, { access: 'write' }, { apiVersion: 'next' },
      { skill: { ...operation.skill, digest: 'changed' } }, { skill: { ...operation.skill, version: '0.2.0' } },
      ...[{ cluster: 'other' }, { namespace: 'other' }, { deployment: ['web'] }, { command: 'read' }]
        .map(fields => ({ target: { ...operation.target, ...fields } }))]) {
      await expect(service.run({ ...operation, ...patch })).rejects.toBeInstanceOf(Refusal)
    }
    expect(investigate).not.toHaveBeenCalled()
  })
  it('applies the existing IAM session and evidence checks to discovery and use', async () => {
    const { deps, operation } = await setup()
    const { authorize } = fixtureDependencies({ permissions: ['clusters.read'] })
    const restricted = await createSkills({ ...deps, authorize })
    await expect(restricted.catalog()).rejects.toMatchObject({ status: 403 })
    await expect(restricted.run(operation)).rejects.toMatchObject({ status: 403 })
    const expired = await createSkills(fixtureDependencies({ now: () => new Date('2026-08-21T19:16:00Z') }))
    await expect(expired.run(operation)).rejects.toMatchObject({ status: 403 })
  })
  it('protects discovery and rechecks authorization before returning evidence', async () => {
    const { deps, operation } = await setup()
    const deny = await createSkills({ ...deps, authorize: async () => null })
    await expect(deny.catalog()).rejects.toMatchObject({ status: 403 })
    await expect(deny.run(operation)).rejects.toMatchObject({ status: 403 })
    for (const after of [null, { subject: 'other', scope: 'different', revision: '2' }]) {
      const authorize = vi.fn().mockResolvedValueOnce({ subject: 'demo', scope: 'bound', revision: '1' }).mockResolvedValue(after)
      await expect((await createSkills({ ...deps, authorize })).run(operation)).rejects.toMatchObject({ status: 403 })
    }
  })
  it('withholds evidence from replacement objects and invalidates incomplete or future observations', async () => {
    const { deps, operation } = await setup()
    for (const patch of [{ uid: 'new' }, { available: -1 }, { observedAt: '2027-01-01T12:00:00Z' }]) {
      const service = await createSkills({ ...deps, investigate: async binding => ({ ...await deps.investigate(binding), ...patch }) })
      const result = await service.run(operation)
      expect(result.outcome).toBe('unknown')
      if ('uid' in patch) expect(result.evidence).toBeNull()
    }
  })
})
