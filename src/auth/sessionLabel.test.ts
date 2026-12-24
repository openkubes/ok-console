import { describe, expect, it } from 'vitest'
import { sessionMethodLabel } from './sessionLabel'

const live = { simulated: false, fixtureIdentity: false }
const fixture = { simulated: false, fixtureIdentity: true }

describe('sessionMethodLabel', () => {
  it.each([
    [{ method: 'oidc' as const }, live, 'Federated identity'],
    [{ method: 'oidc' as const }, fixture, 'Fixture identity'],
    [{ method: 'local' as const }, live, 'Local session'],
    [{ method: 'local' as const, exceptionalMethod: 'Bootstrap' as const }, live, 'Bootstrap session'],
    [{ method: 'local' as const, exceptionalMethod: 'BreakGlass' as const }, live, 'Break-glass session'],
  ])('labels %o as the actual session method', (session, context, label) => {
    expect(sessionMethodLabel(session, context)).toBe(label)
  })

  it('never relabels Local, Bootstrap or Break-glass sessions as a fixture identity', () => {
    expect(sessionMethodLabel({ method: 'local' }, fixture)).toBe('Local session')
    expect(sessionMethodLabel({ method: 'local', exceptionalMethod: 'Bootstrap' }, fixture)).toBe('Bootstrap session')
    expect(sessionMethodLabel({ method: 'local', exceptionalMethod: 'BreakGlass' }, fixture)).toBe('Break-glass session')
  })

  it('hides the method in the public simulated demo', () => {
    expect(sessionMethodLabel({ method: 'oidc' }, { simulated: true, fixtureIdentity: false })).toBe('Simulated Session')
  })
})
