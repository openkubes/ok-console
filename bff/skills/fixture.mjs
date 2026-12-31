// Fixed server-side scenario. Only the local D1 launcher and tests compose this adapter.
import { readFileSync } from 'node:fs'
import { authorizeSecurityContext } from '../security/authorization.mjs'

const read = path => readFileSync(new URL('../../contracts/' + path, import.meta.url), 'utf8')
const source = { label: 'contracts/skills/v0alpha1/troubleshooting.json', bytes: read('skills/v0alpha1/troubleshooting.json') }
const qualification = {
  profile: 'Local fixtures only',
  digest: '5972982d1d98ab0f34fa5b9eadc0bb5ce5bbbfd53990b20799b9d4245a2ae909',
}

export function fixtureDependencies({ now = () => new Date('2026-08-21T19:10:00Z'), permissions } = {}) {
  const context = JSON.parse(read('security/v0alpha1/examples/authorization-context.json'))
  if (permissions) context.permissions = permissions
  const rows = [
    { deployment: 'web', available: 1, progress: 'ProgressDeadlineExceeded', minute: '09' },
    { deployment: 'api', available: 3, progress: 'NewReplicaSetAvailable', minute: '09' },
    { deployment: 'worker', available: 3, progress: 'NewReplicaSetAvailable', minute: '01' },
  ]
  const bindings = rows.map(({ deployment }) => ({
    target: { cluster: 'demo', namespace: 'team-a', deployment }, uid: 'demo-uid-' + deployment,
  }))
  return {
    source, qualification, now, bindings,
    async authorize({ target, uid }, access) {
      const request = { environmentId: 'community-preview', tenantId: 'tenant-platform' }
      if (!['clusters.read', 'evidence.read'].every(permission =>
        authorizeSecurityContext(context, { ...request, permission }, now).allowed)) return null
      if (target.cluster !== 'demo' || target.namespace !== 'team-a' || access.verb !== 'get'
        || access.resource !== 'apps/deployments' || uid !== 'demo-uid-' + target.deployment
        || !rows.some(row => row.deployment === target.deployment)) return null
      return { subject: context.subject.id, scope: uid, revision: 'fixture-1' }
    },
    async investigate({ target, uid }) {
      const sample = rows.find(row => row.deployment === target.deployment)
      return sample ? { ref: 'deployment-status/' + sample.deployment, uid,
        observedAt: '2026-08-21T19:' + sample.minute + ':00Z', desired: 3, available: sample.available, progress: sample.progress } : null
    },
  }
}
