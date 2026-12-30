// UAM-1 (ADR-Platform-052): what Console access grants add to one request, and which permissions only they give.
import { describe, expect, it } from 'vitest'
import { PostgresSessionStore } from './postgresSessionStore.mjs'

const grant = { clusterId: 'cluster-a', namespaceScope: 'All', namespaces: [], level: 'Viewer' }
const merge = (permissions: string[], grants: unknown, method = 'OIDC', authorizationRevision = 'rev-1') =>
  PostgresSessionStore.prototype.withConsoleAccess.call({ consoleAccessGrants: async () => grants },
    { subject: { id: 's', method }, permissions, authorizationRevision })

describe('Console access in the session decision', () => {
  it('a sign-in-only user: the three read permissions, all of them only from Console access', async () => {
    const { effective, consoleAccess, consoleAccessOnly } = await merge([], [grant])
    expect(effective.permissions).toEqual(['platform.read', 'clusters.read', 'evidence.read'])
    expect(consoleAccess).toEqual([grant])
    expect(consoleAccessOnly).toEqual(['platform.read', 'clusters.read', 'evidence.read'])
  })

  it('a mapped reader keeps its own permissions: Console access adds nothing it already has', async () => {
    const { consoleAccessOnly } = await merge(['platform.read', 'clusters.read', 'clusters.register'], [grant])
    expect(consoleAccessOnly).toEqual(['evidence.read'])
  })

  it('no grant, an enrolment-limited Local session or a failed read: nothing added', async () => {
    for (const [permissions, grants, method, revision] of [[[], [], 'OIDC', 'rev'], [[], [grant], 'Local', 'local-mfa:1'], [[], 'x', 'OIDC', 'rev']] as const) {
      const { effective, consoleAccessOnly } = await merge([...permissions], grants, method, revision)
      expect(effective.permissions).toEqual([])
      expect(consoleAccessOnly).toBeUndefined()
    }
  })
})
