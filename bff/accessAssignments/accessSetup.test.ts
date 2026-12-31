// @vitest-environment node
// ADR-046 amendment (final access model): the cluster owner's access setup. Pinned presets (exact verbs), the bounded
// writer (never cluster-admin, ClusterRoleBindings only to the read-only cluster viewer (UAM-3b), bind only on the
// presets and the cluster viewer), the admission policies and the explicit owner switch for full Super Admin administration.
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { RESOURCES } from '../security/assignments.mjs'
import { accessSetupDocuments, CLUSTER_VIEWER, CLUSTER_VIEWER_RULES, EDITOR_RULES, PRESET_ROLES, protectedExpression, renderAccessSetup, VIEWER_RULES } from './accessSetup.mjs'
import { DEFAULT_PROTECTED_NAMESPACES, isProtected, protectedNamespacesFrom } from './protectedNamespaces.mjs'

type Rule = { apiGroups: string[], resources: string[], verbs: string[], resourceNames?: string[] }
type K8sObject = { kind: string, metadata: { name: string, namespace?: string }, rules?: Rule[], roleRef?: { kind: string, name: string },
  subjects?: { kind: string, name: string, namespace?: string }[], spec?: Record<string, unknown> } & Record<string, unknown>
const allows = (rules: readonly Rule[], group: string, resource: string, verb: string) =>
  rules.some(rule => rule.apiGroups.includes(group) && rule.resources.includes(resource) && rule.verbs.includes(verb))
const MUTATING = ['create', 'update', 'patch', 'delete', 'deletecollection', 'bind', 'escalate', 'impersonate', '*']
const find = (objects: K8sObject[], kind: string, name: string) => objects.find(item => item.kind === kind && item.metadata.name === name)!
const subjectsOf = (objects: K8sObject[], roleName: string) => objects.filter(item => item.roleRef?.name === roleName).flatMap(item => item.subjects ?? [])

describe('presets: Viewer and Editor (ADR-046 §4, pinned)', () => {
  it('Viewer lists every Console inventory kind (same visibility as Editor) and carries no mutating verb', () => {
    // Founder D4 (2026-12-26): Developers read every namespaced inventory kind, including NetworkPolicies,
    // PodDisruptionBudgets and ServiceAccounts, in their assigned namespaces.
    for (const { group, resource } of Object.values(RESOURCES)) {
      for (const verb of ['get', 'list', 'watch']) expect({ resource, verb, viewer: allows(VIEWER_RULES, group, resource, verb) }).toEqual({ resource, verb, viewer: true })
    }
    expect(allows(VIEWER_RULES, '', 'serviceaccounts/token', 'create')).toBe(false)
    for (const [group, resource] of [['', 'configmaps'], ['networking.k8s.io', 'ingresses'], ['autoscaling', 'horizontalpodautoscalers'], ['', 'pods/log']]) {
      expect(allows(VIEWER_RULES, group, resource, 'get')).toBe(true)
    }
    expect(VIEWER_RULES.flatMap(rule => rule.verbs).filter(verb => MUTATING.includes(verb))).toEqual([])
    expect(allows(VIEWER_RULES, '', 'secrets', 'get')).toBe(false)
  })

  it('Editor is a superset of Viewer', () => {
    for (const rule of VIEWER_RULES) for (const group of rule.apiGroups) for (const resource of rule.resources) for (const verb of rule.verbs) {
      expect({ group, resource, verb, editor: allows(EDITOR_RULES, group, resource, verb) }).toEqual({ group, resource, verb, editor: true })
    }
  })

  it('Editor has exactly the kubectl lifecycle verbs on each permitted resource and the scale subresources', () => {
    const lifecycle = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete']
    const pairs: [string, string][] = [['apps', 'deployments'], ['apps', 'statefulsets'], ['apps', 'daemonsets'], ['apps', 'replicasets'],
      ['batch', 'jobs'], ['batch', 'cronjobs'], ['', 'pods'], ['', 'services'], ['', 'configmaps'], ['', 'secrets'],
      ['autoscaling', 'horizontalpodautoscalers']]
    for (const [group, resource] of pairs) for (const verb of lifecycle) {
      expect({ group, resource, verb, editor: allows(EDITOR_RULES, group, resource, verb) }).toEqual({ group, resource, verb, editor: true })
    }
    // OK-269: PVCs (volumeName can claim a pre-provisioned PV) and Ingresses (controller inputs) are read-only for Editor.
    for (const [group, resource] of [['', 'persistentvolumeclaims'], ['networking.k8s.io', 'ingresses']]) {
      for (const verb of ['get', 'list', 'watch']) expect({ resource, verb, editor: allows(EDITOR_RULES, group, resource, verb) }).toEqual({ resource, verb, editor: true })
      for (const verb of ['create', 'update', 'patch', 'delete']) expect({ resource, verb, editor: allows(EDITOR_RULES, group, resource, verb) }).toEqual({ resource, verb, editor: false })
    }
    // kubectl scale and rollout restart (a patch of the workload template).
    for (const resource of ['deployments/scale', 'statefulsets/scale', 'replicasets/scale']) for (const verb of ['get', 'update', 'patch']) {
      expect(allows(EDITOR_RULES, 'apps', resource, verb)).toBe(true)
    }
    // Nothing beyond those verbs anywhere.
    expect([...new Set(EDITOR_RULES.flatMap(rule => rule.verbs))].sort()).toEqual([...lifecycle].sort())
  })

  it('Editor never grants RBAC, ServiceAccounts, namespaces, CRDs, exec/attach/port-forward/ephemeral containers, endpoints or platform controllers', () => {
    const groups = EDITOR_RULES.flatMap(rule => rule.apiGroups)
    for (const forbidden of ['rbac.authorization.k8s.io', 'apiextensions.k8s.io', 'argoproj.io', 'source.toolkit.fluxcd.io', 'kustomize.toolkit.fluxcd.io',
      'helm.toolkit.fluxcd.io', 'pkg.crossplane.io', 'apiextensions.crossplane.io', 'cert-manager.io', 'admissionregistration.k8s.io', '*']) {
      expect(groups).not.toContain(forbidden)
    }
    const resources = EDITOR_RULES.flatMap(rule => rule.resources)
    // ServiceAccounts are readable (Viewer, founder D4) but never written.
    const written = EDITOR_RULES.filter(rule => rule.verbs.some(verb => !['get', 'list', 'watch'].includes(verb))).flatMap(rule => rule.resources)
    expect(written).not.toContain('serviceaccounts')
    for (const forbidden of ['serviceaccounts/token', 'namespaces', 'pods/exec', 'pods/attach', 'pods/portforward',
      'pods/ephemeralcontainers', 'endpoints', 'endpointslices', 'nodes', 'roles', 'rolebindings', '*']) expect(resources).not.toContain(forbidden)
  })
})

describe('UAM-3b: the read-only cluster viewer (ADR-052 §6, founder Option 2)', () => {
  const objects = renderAccessSetup() as K8sObject[]
  it('is rendered, pinned and read-only', () => {
    expect(find(objects, 'ClusterRole', CLUSTER_VIEWER).rules).toEqual(CLUSTER_VIEWER_RULES)
    expect(CLUSTER_VIEWER_RULES.every(rule => rule.verbs.join() === 'get,list,watch')).toBe(true)
    expect(CLUSTER_VIEWER_RULES.some(rule => rule.resourceNames)).toBe(false)
  })
  it('kubectl get pods -A, get namespaces, nodes, PersistentVolumes and StorageClasses', () => {
    for (const [group, resource] of [['', 'pods'], ['', 'namespaces'], ['', 'nodes'], ['', 'persistentvolumes'], ['storage.k8s.io', 'storageclasses'],
      ['', 'events'], ['', 'services'], ['apps', 'deployments'], ['batch', 'jobs'], ['networking.k8s.io', 'ingresses']]) {
      for (const verb of ['get', 'list', 'watch']) expect({ resource, verb, allowed: allows(CLUSTER_VIEWER_RULES, group, resource, verb) }).toEqual({ resource, verb, allowed: true })
    }
  })
  it('never Secrets, ConfigMaps, pod logs or KubeVirt VirtualMachines, never exec, tokens, RBAC or a wildcard', () => {
    const resources = CLUSTER_VIEWER_RULES.flatMap(rule => rule.resources)
    expect(CLUSTER_VIEWER_RULES.every(rule => rule.resources.length > 0)).toBe(true)
    expect(CLUSTER_VIEWER_RULES.flatMap(rule => rule.apiGroups)).not.toContain('kubevirt.io')
    for (const forbidden of ['secrets', 'configmaps', 'pods/log', 'virtualmachines', 'virtualmachineinstances', 'pods/exec', 'pods/attach', 'pods/portforward', 'pods/proxy', 'nodes/proxy',
      'serviceaccounts/token', 'roles', 'rolebindings', 'clusterroles', 'clusterrolebindings', '*']) expect(resources).not.toContain(forbidden)
    expect(CLUSTER_VIEWER_RULES.flatMap(rule => rule.apiGroups)).not.toContain('*')
    expect(CLUSTER_VIEWER_RULES.flatMap(rule => rule.apiGroups)).not.toContain('rbac.authorization.k8s.io')
  })
  it('the namespace presets keep ConfigMaps, pod logs and KubeVirt VirtualMachines (eligible namespaces)', () => {
    expect(allows(VIEWER_RULES, '', 'configmaps', 'get') && allows(VIEWER_RULES, '', 'pods/log', 'get')).toBe(true)
    expect(allows(VIEWER_RULES, 'kubevirt.io', 'virtualmachines', 'list')).toBe(true)
  })
})

describe('access setup: writer, issuer and owner switch', () => {
  const objects = renderAccessSetup() as K8sObject[]

  it('the writer never binds cluster-admin, writes ClusterRoleBindings only through the guard and binds only the presets and the cluster viewer', () => {
    const writerRoles = [find(objects, 'ClusterRole', 'openkubes-access-writer'), find(objects, 'Role', 'console-writer'), find(objects, 'Role', 'console-writer-renew')]
    const rules = writerRoles.flatMap(role => role.rules!)
    const bind = rules.filter(rule => rule.verbs.includes('bind'))
    expect(bind).toEqual([{ apiGroups: ['rbac.authorization.k8s.io'], resources: ['clusterroles'], resourceNames: [...Object.values(PRESET_ROLES), CLUSTER_VIEWER], verbs: ['bind'] }])
    expect(JSON.stringify(rules)).not.toContain('cluster-admin')
    // UAM-3a D4: besides the existing verbs, only read-only `get` by name on its own setup objects (drift detection).
    const reads = rules.filter(rule => rule.verbs.includes('get') && !rule.resources.includes('namespaces'))
    expect(reads.every(rule => rule.verbs.length === 1 && rule.resourceNames?.length)).toBe(true)
    expect(reads.flatMap(rule => rule.resourceNames)).not.toContain('cluster-admin')
    // UAM-3b: create/delete (the writer guard admits only the cluster viewer shape), never update or patch.
    expect(rules.filter(rule => rule.resources.includes('clusterrolebindings') && !rule.resourceNames).flatMap(rule => rule.verbs)).toEqual(['create', 'delete', 'list'])
    expect(rules.some(rule => rule.verbs.some(verb => ['escalate', 'impersonate', '*', 'update', 'patch'].includes(verb)))).toBe(false)
    expect(rules.some(rule => ['roles', 'clusterroles'].some(resource => rule.resources.includes(resource)) && rule.verbs.some(verb => !['bind', 'get'].includes(verb)))).toBe(false)
    expect(rules.some(rule => rule.resources.some(resource => resource.startsWith('validatingadmissionpolic')) && rule.verbs.some(verb => verb !== 'get'))).toBe(false)
    // ServiceAccount writes only in openkubes-access; RoleBinding writes create/delete only (never update).
    expect(find(objects, 'Role', 'console-writer')).toMatchObject({ metadata: { namespace: 'openkubes-access' },
      rules: [{ apiGroups: [''], resources: ['serviceaccounts'], verbs: ['create', 'delete', 'list'] },
        { apiGroups: ['rbac.authorization.k8s.io'], resources: ['roles', 'rolebindings'], resourceNames: ['credential-issuer', 'console-writer'], verbs: ['get'] }] })
    expect(rules.find(rule => rule.resources.includes('rolebindings'))!.verbs).toEqual(['create', 'delete', 'list'])
    expect(subjectsOf(objects, 'openkubes-access-writer')).toEqual([{ kind: 'ServiceAccount', name: 'console-writer', namespace: 'openkubes-system' }])
  })

  it('OK-275: the issuer guards enforce the cluster\'s own audience; a malformed audience renders nothing', () => {
    const custom = renderAccessSetup({ audience: 'https://kubernetes.default.svc' })
    const guards = JSON.stringify([find(custom, 'ValidatingAdmissionPolicy', 'openkubes-issuer-token-guard'), find(custom, 'ValidatingAdmissionPolicy', 'openkubes-access-issuer-guard')])
    expect(guards).toContain('https://kubernetes.default.svc\\"]')
    expect(guards).not.toContain('svc.cluster.local')
    for (const audience of ['', 'a,b', 'two words', 'x'.repeat(256)]) expect(() => renderAccessSetup({ audience })).toThrow('Invalid token audience.')
  })

  it('the issuer may review in every namespace and mint only in openkubes-access; no RBAC verbs', () => {
    expect(find(objects, 'ClusterRole', 'openkubes-access-reviewer').rules).toEqual([{ apiGroups: ['authorization.k8s.io'], resources: ['localsubjectaccessreviews'], verbs: ['create'] }])
    expect(find(objects, 'ClusterRoleBinding', 'openkubes-access-reviewer').subjects).toEqual([{ kind: 'ServiceAccount', name: 'console-issuer', namespace: 'openkubes-system' }])
    expect(find(objects, 'Role', 'credential-issuer').metadata.namespace).toBe('openkubes-access')
    expect(find(objects, 'Role', 'console-issuer-renew').rules).toEqual([{ apiGroups: [''], resources: ['serviceaccounts/token'], resourceNames: ['console-issuer'], verbs: ['create'] }])
  })

  it('renders the Super Admin cluster-admin binding only with the explicit owner switch', () => {
    expect(objects.some(item => item.roleRef?.name === 'cluster-admin')).toBe(false)
    expect(objects.some(item => item.metadata.name === 'ok-super-admin')).toBe(false)
    const enabled = renderAccessSetup({ superAdminClusterAdmin: true }) as K8sObject[]
    const admin = enabled.filter(item => item.roleRef?.name === 'cluster-admin')
    expect(admin).toEqual([{ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'openkubes-super-admin' },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'cluster-admin' },
      subjects: [{ kind: 'ServiceAccount', name: 'ok-super-admin', namespace: 'openkubes-access' }] }])
    expect(find(enabled, 'ServiceAccount', 'ok-super-admin')).toMatchObject({ metadata: { namespace: 'openkubes-access' }, automountServiceAccountToken: false })
    // Truthy values other than `true` do not count as the switch.
    expect((renderAccessSetup({ superAdminClusterAdmin: 'true' as unknown as boolean }) as K8sObject[]).some(item => item.roleRef?.name === 'cluster-admin')).toBe(false)
  })

  it('the CLI renders the same documents and the switch only on request', () => {
    const plain = execFileSync(process.execPath, ['scripts/access-setup.mjs'], { encoding: 'utf8', env: { PATH: process.env.PATH } })
    expect(plain).toBe(accessSetupDocuments())
    expect(plain).not.toContain('cluster-admin')
    expect(execFileSync(process.execPath, ['scripts/access-setup.mjs', '--super-admin-cluster-admin'], { encoding: 'utf8', env: { PATH: process.env.PATH } }))
      .toContain('"cluster-admin"')
  })
})

describe('access setup: admission policies', () => {
  const objects = renderAccessSetup() as K8sObject[]
  const policy = (name: string) => find(objects, 'ValidatingAdmissionPolicy', name).spec as { failurePolicy: string,
    matchConditions: { expression: string }[], validations: { expression: string }[], variables?: { name: string, expression: string }[],
    matchConstraints: { resourceRules: { resources: string[], operations: string[] }[] } }
  const text = (name: string) => JSON.stringify(policy(name))

  it('binds every policy fail-closed with Deny', () => {
    for (const name of ['openkubes-access-writer-guard', 'openkubes-access-preset-guard', 'openkubes-access-developer-workloads',
      'openkubes-issuer-token-guard', 'openkubes-access-issuer-guard', 'openkubes-access-no-token-secrets']) {
      expect(policy(name).failurePolicy).toBe('Fail')
      expect(find(objects, 'ValidatingAdmissionPolicyBinding', name).spec).toEqual({ policyName: name, validationActions: ['Deny'] })
    }
  })

  it('writer guard: labels, presets, single Console subject, protected namespaces, Editor only with restricted, never UPDATE or ClusterRoleBindings', () => {
    const guard = policy('openkubes-access-writer-guard')
    expect(guard.matchConditions[0].expression).toBe("request.userInfo.username == 'system:serviceaccount:openkubes-system:console-writer'")
    expect(guard.matchConstraints.resourceRules.flatMap(rule => rule.resources)).toEqual(['serviceaccounts', 'rolebindings', 'clusterrolebindings'])
    const all = text('openkubes-access-writer-guard')
    for (const fragment of ["request.operation != 'UPDATE'", "request.resource.resource != 'clusterrolebindings' || (", 'access.openkubes.io/managed-by',
      'openkubes-access-viewer', 'openkubes-access-editor', 'size(variables.target.subjects) == 1', 'access.openkubes.io/service-account',
      "namespaceObject.metadata.labels['pod-security.kubernetes.io/enforce'] == 'restricted'", '!variables.binding || !variables.protected']) {
      expect(all).toContain(fragment.replaceAll('"', '\\"'))
    }
    expect(all).not.toContain('cluster-admin')
    // UAM-3b: a writer ClusterRoleBinding binds exactly its own Console ServiceAccount to the cluster viewer, nothing else.
    const crb = guard.validations.find(item => item.expression.startsWith("request.resource.resource != 'clusterrolebindings'"))!.expression
    expect(crb).toContain('variables.target.roleRef.name in ["openkubes-access-cluster-viewer"]')
    expect(crb).not.toContain('openkubes-access-viewer"')
    expect(crb).not.toContain('openkubes-access-editor')
    for (const fragment of ['size(variables.target.subjects) == 1', "variables.target.subjects[0].namespace == 'openkubes-access'",
      "variables.target.subjects[0].name.startsWith('ok-dev-')", "variables.target.metadata.labels['access.openkubes.io/service-account'] == variables.target.subjects[0].name"]) {
      expect(crb).toContain(fragment)
    }
    // A RoleBinding can never bind the cluster viewer (the preset list does not contain it).
    const rb = guard.validations.find(item => item.expression.startsWith('!variables.binding || ('))!.expression
    expect(rb).toContain('in ["openkubes-access-viewer","openkubes-access-editor"]')
    expect(rb).not.toContain(CLUSTER_VIEWER)
  })

  it('renders the protected list from the central configuration (names and prefixes)', () => {
    expect(protectedExpression(DEFAULT_PROTECTED_NAMESPACES)).toBe('["kube-system","kube-public","kube-node-lease","argocd","flux-system","crossplane-system","cert-manager"]' +
      '.exists(n, request.namespace == n) || ["openkubes-"].exists(p, request.namespace.startsWith(p))')
    const custom = renderAccessSetup({ protectedNamespaces: ['kube-system', 'platform-*'] }) as K8sObject[]
    const guard = find(custom, 'ValidatingAdmissionPolicy', 'openkubes-access-writer-guard').spec as { variables: { name: string, expression: string }[] }
    expect(guard.variables?.find(item => item.name === 'protected')!.expression)
      .toBe('["kube-system"].exists(n, request.namespace == n) || ["platform-"].exists(p, request.namespace.startsWith(p))')
    const preset = find(custom, 'ValidatingAdmissionPolicy', 'openkubes-access-preset-guard').spec as { validations: { expression: string }[] }
    expect(preset.validations[0].expression).toContain('["platform-"]')
  })

  it('preset guard applies whoever writes a preset RoleBinding', () => {
    const guard = policy('openkubes-access-preset-guard')
    expect(guard.matchConditions[0].expression).toContain("object.roleRef.name in [\"openkubes-access-viewer\",\"openkubes-access-editor\"]")
    expect(guard.matchConditions[0].expression).not.toContain('userInfo')
  })

  it('developer-workload guard: default or owner-listed ServiceAccounts, no custom-audience projected tokens unless usable, no externalIPs, no token Secrets; no automount requirement', () => {
    const guard = policy('openkubes-access-developer-workloads')
    expect(guard.matchConditions[0].expression).toBe("request.userInfo.username.startsWith('system:serviceaccount:openkubes-access:ok-dev-')")
    expect(guard.matchConstraints.resourceRules.flatMap(rule => rule.resources).sort()).toEqual(['cronjobs', 'daemonsets', 'deployments', 'jobs', 'pods',
      'replicasets', 'secrets', 'services', 'statefulsets'])
    const all = text('openkubes-access-developer-workloads')
    for (const fragment of ['access.openkubes.io/developer-usable-serviceaccounts', "variables.serviceAccount == 'default' || variables.usableAccount",
      'serviceAccountToken', 'externalIPs', 'kubernetes.io/service-account-token', 'object.spec.jobTemplate.spec.template.spec', 'serviceAccountName']) {
      expect(all).toContain(fragment)
    }
    // The injected default-audience token (as with automounting) passes; only another audience needs a usable SA.
    expect(all).toContain("s.serviceAccountToken.audience == ''")
    // Plain `kubectl create deployment` must pass: no automountServiceAccountToken requirement.
    expect(all).not.toContain('automountServiceAccountToken')
  })

  it('developer-workload guard re-checks the namespace on every Developer write: not protected, Pod Security restricted (OK-269 D)', () => {
    const guard = policy('openkubes-access-developer-workloads')
    expect(guard.variables?.find(item => item.name === 'protected')?.expression).toContain('request.namespace')
    const [protectedCheck, restricted] = guard.validations.map(item => item.expression)
    expect(protectedCheck).toBe('!variables.protected')
    expect(restricted).toContain("namespaceObject.metadata.labels['pod-security.kubernetes.io/enforce'] == 'restricted'")
    expect(guard.matchConstraints.resourceRules.every(rule => !rule.operations.includes('DELETE'))).toBe(true)
  })
})

describe('access setup: issuer guards (OK-269 A)', () => {
  type Policy = { matchConstraints: { namespaceSelector?: unknown, resourceRules: { resources: string[], operations: string[] }[] },
    matchConditions?: { expression: string }[], validations: { expression: string }[] }
  const objects = renderAccessSetup({ superAdminClusterAdmin: true }) as K8sObject[]
  const policy = (name: string) => find(objects, 'ValidatingAdmissionPolicy', name).spec as unknown as Policy
  const inNamespace = (namespace: string) => ({ matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: [namespace] }] })

  it('self tokens: the E1 guard (openkubes #616) for console-issuer and console-writer, whoever asks: API audience, at most one hour', () => {
    const guard = policy('openkubes-issuer-token-guard')
    expect(guard.matchConstraints).toEqual({ namespaceSelector: inNamespace('openkubes-system'),
      resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE'], resources: ['serviceaccounts/token'] }] })
    expect(guard.matchConditions).toEqual([{ name: 'console-identity', expression: 'request.name in ["console-issuer","console-writer"]' }])
    expect(guard.validations.map(item => item.expression)).toEqual([
      'has(object.spec.audiences) && object.spec.audiences == ["https://kubernetes.default.svc.cluster.local"]',
      'has(object.spec.expirationSeconds) && object.spec.expirationSeconds <= 3600'])
  })

  it('issued credentials: only Console ServiceAccounts, API audience, at most 1 h, bound to their own anchor; anchors are empty Opaque Secrets', () => {
    const guard = policy('openkubes-access-issuer-guard')
    expect(guard.matchConstraints.namespaceSelector).toEqual(inNamespace('openkubes-access'))
    expect(guard.matchConstraints.resourceRules.map(rule => [rule.resources, rule.operations])).toEqual([
      [['serviceaccounts/token'], ['CREATE']], [['secrets'], ['CREATE', 'UPDATE', 'DELETE']]])
    expect(guard.matchConditions).toEqual([{ name: 'issuer', expression: "request.userInfo.username == 'system:serviceaccount:openkubes-system:console-issuer'" }])
    const all = JSON.stringify(guard.validations)
    for (const fragment of ["request.name.startsWith('ok-dev-') || request.name == 'ok-super-admin'", 'object.spec.audiences == [\\"https://kubernetes.default.svc.cluster.local\\"]',
      'object.spec.expirationSeconds <= 3600', "object.spec.boundObjectRef.kind == 'Secret'", "object.spec.boundObjectRef.name.startsWith(request.name + '-cred-')",
      "object.spec.boundObjectRef.uid != ''", "request.operation != 'UPDATE'", "object.type == 'Opaque'", 'size(object.data) == 0', 'openkubes.io/credential-anchor']) {
      expect(all).toContain(fragment.replaceAll("'", "'"))
    }
  })

  it('the anchor pattern matches exactly the names the issuance path creates', async () => {
    const { ANCHOR_PATTERN } = await import('./accessSetup.mjs')
    const pattern = new RegExp(ANCHOR_PATTERN)
    const grant = 'b6a1f7a2c3d44e5f8a9b0c1d2e3f4a5b'
    for (const name of [`ok-dev-0123abcd-cred-${grant}`, `ok-super-admin-cred-${grant}`]) expect({ name, ok: pattern.test(name) }).toEqual({ name, ok: true })
    for (const name of [`console-issuer-cred-${grant}`, `ok-dev-x-cred-${grant.slice(1)}`, `ok-dev-x-cred-${grant.toUpperCase()}`, 'ok-dev-x', `default-token-${grant}`, `ok-dev--cred-${grant}`]) {
      expect({ name, ok: pattern.test(name) }).toEqual({ name, ok: false })
    }
  })

  it('no ServiceAccount token Secret in openkubes-access, whoever writes', () => {
    const guard = policy('openkubes-access-no-token-secrets')
    expect(guard.matchConditions).toBeUndefined()
    expect(guard.matchConstraints.namespaceSelector).toEqual(inNamespace('openkubes-access'))
    expect(guard.validations).toEqual([{ expression: "!has(object.type) || object.type != 'kubernetes.io/service-account-token'", message: 'No ServiceAccount token Secrets in openkubes-access.' }])
  })
})

describe('protected namespaces (central list)', () => {
  it('defaults to the ADR list and adds the Console namespace; a configured list replaces the default', () => {
    expect(protectedNamespacesFrom({})).toEqual([...DEFAULT_PROTECTED_NAMESPACES])
    expect(protectedNamespacesFrom({ OK_CONSOLE_NAMESPACE: 'console' })).toContain('console')
    expect(protectedNamespacesFrom({ OK_CONSOLE_PROTECTED_NAMESPACES: 'kube-system, platform-*' })).toEqual(['kube-system', 'platform-*'])
    for (const value of ['', 'Kube-System', '*', 'a,,b*c', 'kube system']) expect(() => protectedNamespacesFrom({ OK_CONSOLE_PROTECTED_NAMESPACES: value })).toThrow()
  })

  it('matches exact names and prefixes; invalid names count as protected (fail closed)', () => {
    const list = protectedNamespacesFrom({})
    for (const name of ['kube-system', 'kube-public', 'kube-node-lease', 'openkubes-system', 'openkubes-access', 'argocd', 'flux-system', 'crossplane-system', 'cert-manager']) {
      expect({ name, protected: isProtected(name, list) }).toEqual({ name, protected: true })
    }
    for (const name of ['default', 'demo', 'team-a', 'kube-extra', 'argocd-apps']) expect({ name, protected: isProtected(name, list) }).toEqual({ name, protected: false })
    expect(isProtected('Demo', list)).toBe(true)
    expect(isProtected(undefined, list)).toBe(true)
  })
})
