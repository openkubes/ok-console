import { loadAccessProfile } from '../../access-gateway/profile.mjs'

const RBAC = 'rbac.authorization.k8s.io'
const rbacRef = (kind, name) => ({ apiGroup: RBAC, kind, name })

export function gatewayRbac(profile) {
  const [, , serviceNamespace, serviceName] = profile.credentialSubject.split(':')
  const name = 'openkubes-access-' + profile.username.slice('ok-access:'.length, 'ok-access:'.length + 20)
  const workload = { name, namespace: profile.namespace }
  const service = { kind: 'ServiceAccount', name: serviceName, namespace: serviceNamespace }
  const renewal = { name: name + '-renewal', namespace: serviceNamespace }
  const operator = { apiGroup: RBAC, kind: 'User', name: profile.username }
  return {
    apiVersion: 'v1', kind: 'List',
    items: [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: serviceName, namespace: serviceNamespace },
        automountServiceAccountToken: false },
      { apiVersion: RBAC + '/v1', kind: 'ClusterRole', metadata: { name },
        rules: [{ apiGroups: [''], resources: ['users'], resourceNames: [profile.username], verbs: ['impersonate'] }] },
      { apiVersion: RBAC + '/v1', kind: 'ClusterRoleBinding', metadata: { name },
        roleRef: rbacRef('ClusterRole', name), subjects: [service] },
      { apiVersion: RBAC + '/v1', kind: 'Role', metadata: workload,
        rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] }] },
      { apiVersion: RBAC + '/v1', kind: 'RoleBinding', metadata: workload,
        roleRef: rbacRef('Role', name), subjects: [operator] },
      // OK-261: the gateway may renew only its own short-lived credential (TokenRequest for this ServiceAccount).
      { apiVersion: RBAC + '/v1', kind: 'Role', metadata: renewal,
        rules: [{ apiGroups: [''], resources: ['serviceaccounts/token'], resourceNames: [serviceName], verbs: ['create'] }] },
      { apiVersion: RBAC + '/v1', kind: 'RoleBinding', metadata: renewal,
        roleRef: rbacRef('Role', renewal.name), subjects: [service] },
    ],
  }
}

if (process.argv.length !== 3) throw new Error('Provide exactly one absolute gateway profile path.')
const profile = await loadAccessProfile(process.argv[2])
process.stdout.write(JSON.stringify(gatewayRbac(profile), null, 2) + '\n')
