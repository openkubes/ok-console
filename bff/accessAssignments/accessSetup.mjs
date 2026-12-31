// ADR-046 amendment (final access model): the cluster owner's "access setup" for a registered cluster, Pull or Outbound
// alike (decision 9: registration installs only the read-only Producer; access is a separate, explicit owner step).
// One renderer for okdev, the RBAC tests and the operator documentation (docs/install/access-setup.md):
//
//   - the Console issuer (openkubes-system/console-issuer): mints Secret-bound tokens for ServiceAccounts in
//     openkubes-access, renews its own token, and may ask LocalSubjectAccessReview in every namespace (decision 8);
//   - the bounded Console writer (openkubes-system/console-writer, decision 7): ServiceAccounts in openkubes-access,
//     RoleBindings in any namespace that bind only the two presets, read namespaces and bindings (to report where Editor
//     is unsafe); UAM-3b: ClusterRoleBindings only to the read-only cluster viewer (the writer guard fixes their shape);
//     no Role/ClusterRole writes, no escalate;
//   - the pinned presets openkubes-access-viewer and openkubes-access-editor (ADR-046 §4; explicit rules, no
//     aggregation). Viewer and Editor give the same visibility; Editor adds mutation only;
//   - UAM-3b (ADR-052 §6, founder decision 2026-12-31, Option 2): the pinned read-only openkubes-access-cluster-viewer
//     for all-namespaces assignments: cluster-scoped kinds and the Viewer kinds in every namespace, without Secrets,
//     ConfigMaps and pod logs. Never a write verb;
//   - fail-closed ValidatingAdmissionPolicies: the writer guard, the preset-binding guard (whoever writes), the
//     Developer-workload guard (decision 6, the Editor escalation boundary) and the issuer guards (OK-269): Kubernetes,
//     not only the Console process, enforces the issuer's subjects, audience, lifetime, anchor binding and Secret types;
//   - optionally (`superAdminClusterAdmin`), the owner-authorized full administration: `cluster-admin` bound to
//     openkubes-access/ok-super-admin. Only the owner applies it with their own credential; the writer can never
//     create it (`bind` only on the presets and the cluster viewer, and the writer guard).
//
// Output: Kubernetes objects; `renderAccessSetup` returns them, `accessSetupDocuments` a multi-document stream (JSON
// documents, which kubectl reads as YAML).
import { DEFAULT_PROTECTED_NAMESPACES, splitProtected } from './protectedNamespaces.mjs'
// The token audience of the Console's native credentials: the in-cluster default, or the cluster's own (OK-275), the same
// value as the cluster's profile.
import { API_AUDIENCE, validAudience } from '../kubeconfig/profiles.mjs'

export const ACCESS_NAMESPACE = 'openkubes-access'
export const SYSTEM_NAMESPACE = 'openkubes-system'
export const ISSUER = 'console-issuer'
export const WRITER = 'console-writer'
export const SUPER_ADMIN_SERVICE_ACCOUNT = 'ok-super-admin'
export const PRESET_ROLES = Object.freeze({ Viewer: 'openkubes-access-viewer', Editor: 'openkubes-access-editor' })
export const CLUSTER_VIEWER = 'openkubes-access-cluster-viewer'
export const DEVELOPER_PREFIX = 'ok-dev-'
export const USABLE_ANNOTATION = 'access.openkubes.io/developer-usable-serviceaccounts'
export const POD_SECURITY_ENFORCE = 'pod-security.kubernetes.io/enforce'
// Upper bounds Kubernetes enforces on the issuer: its own and the writer's tokens (seed and self-renewal), and the
// credentials it mints. One Native Access kubeconfig lifetime policy for Super Admins and Developers (founder decision
// 2026-12-25): at most one hour; a cluster profile may choose 10 min–1 h.
export const SELF_TOKEN_MAX_SECONDS = 3600
export const CREDENTIAL_MAX_SECONDS = 3600

const READ = Object.freeze(['get', 'list', 'watch'])
const WRITE = Object.freeze(['create', 'update', 'patch', 'delete'])
const RBAC = 'rbac.authorization.k8s.io'

// Every kind the Console inventory shows in a namespace (R1 RESOURCES), plus configmaps and quotas (ADR-046 §4).
// Founder D4: namespace-scoped read of NetworkPolicies, PodDisruptionBudgets and ServiceAccounts (objects only; no
// tokens). Read only: no Secrets, exec, attach, port-forward, token requests or RBAC objects.
export const VIEWER_RULES = Object.freeze([
  { apiGroups: [''], resources: ['pods', 'pods/log', 'services', 'configmaps', 'events', 'persistentvolumeclaims', 'resourcequotas', 'limitranges', 'serviceaccounts'], verbs: READ },
  { apiGroups: ['apps'], resources: ['deployments', 'replicasets', 'statefulsets', 'daemonsets'], verbs: READ },
  { apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: READ },
  { apiGroups: ['networking.k8s.io'], resources: ['ingresses', 'networkpolicies'], verbs: READ },
  { apiGroups: ['autoscaling'], resources: ['horizontalpodautoscalers'], verbs: READ },
  { apiGroups: ['policy'], resources: ['poddisruptionbudgets'], verbs: READ },
  { apiGroups: ['events.k8s.io'], resources: ['events'], verbs: READ },
  { apiGroups: ['kubevirt.io'], resources: ['virtualmachines'], verbs: READ },
])

// UAM-3b (ADR-052 §6; founder decision 2026-12-31, Option 2): read-only, cluster-wide. The cluster-scoped kinds kubectl
// needs for `get namespaces`, `get nodes`, PersistentVolumes and StorageClasses, and the Viewer kinds in every namespace
// (so `kubectl get pods -A` works), except ConfigMaps, pod logs and KubeVirt VirtualMachines: those stay readable only
// through the namespace bindings in eligible namespaces, so platform configuration, logs and VM specs (cloud-init user
// data often carries credentials; founder decision 2026-12-31) in protected namespaces stay closed. Never Secrets, never
// a write verb, never RBAC objects.
export const CLUSTER_EXCLUDED = Object.freeze(['secrets', 'configmaps', 'pods/log', 'virtualmachines'])
export const CLUSTER_VIEWER_RULES = Object.freeze([
  { apiGroups: [''], resources: ['namespaces', 'nodes', 'persistentvolumes'], verbs: READ },
  { apiGroups: ['storage.k8s.io'], resources: ['storageclasses'], verbs: READ },
  ...VIEWER_RULES.map(rule => ({ ...rule, resources: rule.resources.filter(resource => !CLUSTER_EXCLUDED.includes(resource)) }))
    .filter(rule => rule.resources.length),
])

// Viewer + ordinary kubectl lifecycle (create/apply, edit, patch, scale, rollout restart, delete) of workloads, pods,
// services, configmaps, secrets, jobs and HPAs. Never RBAC, serviceaccounts, namespaces, CRDs,
// pods/exec|attach|portforward|ephemeralcontainers, endpoints or platform-controller groups (Argo CD, Flux, Crossplane,
// cert-manager). PVCs and Ingresses stay read-only (OK-269): a PVC can claim a pre-provisioned PersistentVolume by
// `volumeName` (for example a hostPath volume), and Ingress annotations are inputs to cluster-wide ingress controllers.
export const EDITOR_RULES = Object.freeze([
  ...VIEWER_RULES,
  { apiGroups: [''], resources: ['secrets'], verbs: READ },
  { apiGroups: [''], resources: ['pods', 'services', 'configmaps', 'secrets'], verbs: WRITE },
  { apiGroups: ['apps'], resources: ['deployments', 'replicasets', 'statefulsets', 'daemonsets'], verbs: WRITE },
  { apiGroups: ['apps'], resources: ['deployments/scale', 'replicasets/scale', 'statefulsets/scale'], verbs: ['get', 'update', 'patch'] },
  { apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: WRITE },
  { apiGroups: ['autoscaling'], resources: ['horizontalpodautoscalers'], verbs: WRITE },
])

const cel = value => JSON.stringify(value)
const sa = (name, namespace) => ({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name, namespace }, automountServiceAccountToken: false })
const role = (name, namespace, rules) => ({ apiVersion: `${RBAC}/v1`, kind: 'Role', metadata: { name, namespace }, rules })
const roleBinding = (name, namespace, roleName, subject) => ({ apiVersion: `${RBAC}/v1`, kind: 'RoleBinding', metadata: { name, namespace },
  roleRef: { apiGroup: RBAC, kind: 'Role', name: roleName }, subjects: [subject] })
const clusterRole = (name, rules, labels) => ({ apiVersion: `${RBAC}/v1`, kind: 'ClusterRole', metadata: { name, ...(labels ? { labels } : {}) }, rules })
const clusterRoleBinding = (name, roleName, subject) => ({ apiVersion: `${RBAC}/v1`, kind: 'ClusterRoleBinding', metadata: { name },
  roleRef: { apiGroup: RBAC, kind: 'ClusterRole', name: roleName }, subjects: [subject] })
const subject = (name, namespace) => ({ kind: 'ServiceAccount', name, namespace })
const policy = (name, spec) => [
  { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name }, spec: { failurePolicy: 'Fail', ...spec } },
  { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name },
    spec: { policyName: name, validationActions: ['Deny'] } },
]

/** CEL: the request namespace is protected (exact names or prefixes of the installation's central list). */
export function protectedExpression(list) {
  const { names, prefixes } = splitProtected(list)
  return `${cel(names)}.exists(n, request.namespace == n) || ${cel(prefixes)}.exists(p, request.namespace.startsWith(p))`
}
const RESTRICTED = `namespaceObject != null && has(namespaceObject.metadata.labels) && '${POD_SECURITY_ENFORCE}' in namespaceObject.metadata.labels && ` +
  `namespaceObject.metadata.labels['${POD_SECURITY_ENFORCE}'] == 'restricted'`

// A Console binding (RoleBinding or ClusterRoleBinding) binds exactly its own Console ServiceAccount, by name and label,
// to one of `roles`.
const ownBinding = roles => `variables.target.roleRef.apiGroup == '${RBAC}' && variables.target.roleRef.kind == 'ClusterRole' && ` +
  `variables.target.roleRef.name in ${cel(roles)} && size(variables.target.subjects) == 1 && ` +
  `variables.target.subjects[0].kind == 'ServiceAccount' && variables.target.subjects[0].namespace == '${ACCESS_NAMESPACE}' && ` +
  `variables.target.subjects[0].name.startsWith('${DEVELOPER_PREFIX}') && (variables.target.metadata.name == variables.target.subjects[0].name || ` +
  "variables.target.metadata.name.startsWith(variables.target.subjects[0].name + '-')) && " +
  "'access.openkubes.io/service-account' in variables.target.metadata.labels && " +
  "variables.target.metadata.labels['access.openkubes.io/service-account'] == variables.target.subjects[0].name"

// (a) Writer guard: whatever RBAC allows, a writer request is a Console-labelled ok-dev-* ServiceAccount in
// openkubes-access, a Console-labelled RoleBinding of exactly one such ServiceAccount to a preset, in a namespace that
// is not protected, Editor only where Pod Security `restricted` is enforced, or (UAM-3b) a Console-labelled
// ClusterRoleBinding of exactly one such ServiceAccount to the read-only cluster viewer, created or deleted, never any
// other ClusterRoleBinding. Never UPDATE. DELETE of a RoleBinding stays allowed in a namespace that became protected, so
// access can always be removed.
function writerGuard(list) {
  const presets = Object.values(PRESET_ROLES)
  return policy('openkubes-access-writer-guard', {
    matchConstraints: { resourceRules: [
      { apiGroups: [''], apiVersions: ['*'], operations: ['CREATE', 'UPDATE', 'DELETE'], resources: ['serviceaccounts'] },
      { apiGroups: [RBAC], apiVersions: ['*'], operations: ['CREATE', 'UPDATE', 'DELETE'], resources: ['rolebindings', 'clusterrolebindings'] },
    ] },
    matchConditions: [{ name: 'writer', expression: `request.userInfo.username == 'system:serviceaccount:${SYSTEM_NAMESPACE}:${WRITER}'` }],
    variables: [
      { name: 'target', expression: "request.operation == 'DELETE' ? oldObject : object" },
      { name: 'console', expression: "has(variables.target.metadata.labels) && 'access.openkubes.io/managed-by' in variables.target.metadata.labels && " +
        `variables.target.metadata.labels['access.openkubes.io/managed-by'] == 'console' && variables.target.metadata.name.startsWith('${DEVELOPER_PREFIX}')` },
      { name: 'binding', expression: "request.resource.resource == 'rolebindings' && request.operation == 'CREATE'" },
      { name: 'protected', expression: protectedExpression(list) },
    ],
    validations: [
      { expression: "request.operation != 'UPDATE'", message: 'The Console writer never updates access objects.' },
      { expression: `request.resource.resource != 'clusterrolebindings' || (${ownBinding([CLUSTER_VIEWER])})`,
        message: `The Console writer writes only ClusterRoleBindings of exactly its own Console ServiceAccount to ${CLUSTER_VIEWER}.` },
      { expression: 'variables.console', message: `The Console writer manages only Console-labelled ${DEVELOPER_PREFIX}* objects.` },
      { expression: `request.resource.resource != 'serviceaccounts' || request.namespace == '${ACCESS_NAMESPACE}'`,
        message: `Console ServiceAccounts live in ${ACCESS_NAMESPACE} only.` },
      { expression: `!variables.binding || (${ownBinding(presets)})`,
      message: 'A Console RoleBinding binds exactly its own Console ServiceAccount to a preset ClusterRole.' },
      { expression: '!variables.binding || !variables.protected', message: 'Protected namespaces are never Console assignment targets.' },
      { expression: `!variables.binding || variables.target.roleRef.name != '${PRESET_ROLES.Editor}' || (${RESTRICTED})`,
        message: 'Editor is granted only in namespaces that enforce Pod Security restricted.' },
    ],
  })
}

// (b) Preset bindings, whoever writes (decision 7): a preset RoleBinding never lands in a protected namespace, and
// Editor only where Pod Security `restricted` is enforced.
function presetGuard(list) {
  return policy('openkubes-access-preset-guard', {
    matchConstraints: { resourceRules: [
      { apiGroups: [RBAC], apiVersions: ['*'], operations: ['CREATE', 'UPDATE'], resources: ['rolebindings'] },
    ] },
    matchConditions: [{ name: 'preset', expression: `object.roleRef.kind == 'ClusterRole' && object.roleRef.name in ${cel(Object.values(PRESET_ROLES))}` }],
    validations: [
      { expression: `!(${protectedExpression(list)})`, message: 'Protected namespaces never receive OpenKubes access presets.' },
      { expression: `object.roleRef.name != '${PRESET_ROLES.Editor}' || (${RESTRICTED})`,
        message: 'Editor is granted only in namespaces that enforce Pod Security restricted.' },
    ],
  })
}

// (c) Developer-workload guard (decision 6): requests by a Console-managed Developer identity
// (system:serviceaccount:openkubes-access:ok-dev-*). Pods and workload templates run as the namespace `default`
// ServiceAccount or one the cluster owner lists as developer-usable, and mount no projected ServiceAccount token for
// another audience unless it is usable; Services carry no spec.externalIPs; and no ServiceAccount token Secret (a legacy long-lived token the
// token controller would fill in). Pod Security `restricted` (namespace precondition) covers privileged, host and
// capability escapes. A plain `kubectl create deployment` passes: the default ServiceAccount's automounted token is
// harmless because the access-setup precondition is that it holds no RBAC bindings (the reconcile reports a namespace
// where it does and skips Editor there).
// ValidatingAdmissionPolicy cannot read ServiceAccount objects, so the usable list is the namespace annotation
// access.openkubes.io/developer-usable-serviceaccounts (comma-separated names). Only the cluster owner can set it:
// neither preset grants any write on namespaces.
// Every Developer write is also re-checked against the namespace itself (OK-269 D): never in a protected namespace, and
// only where Pod Security `restricted` is enforced. A namespace relabelled away from `restricted` is fenced at once, not
// only after the reconcile removed the Editor RoleBinding. DELETE is not matched, so cleanup always works.
const WORKLOADS = ['pods', 'deployments', 'statefulsets', 'daemonsets', 'replicasets', 'jobs', 'cronjobs']
function developerWorkloadGuard(list) {
  return policy('openkubes-access-developer-workloads', {
    matchConstraints: { resourceRules: [
      { apiGroups: [''], apiVersions: ['*'], operations: ['CREATE', 'UPDATE'], resources: ['pods', 'services', 'secrets'] },
      { apiGroups: ['apps'], apiVersions: ['*'], operations: ['CREATE', 'UPDATE'], resources: ['deployments', 'statefulsets', 'daemonsets', 'replicasets'] },
      { apiGroups: ['batch'], apiVersions: ['*'], operations: ['CREATE', 'UPDATE'], resources: ['jobs', 'cronjobs'] },
    ] },
    matchConditions: [{ name: 'developer',
      expression: `request.userInfo.username.startsWith('system:serviceaccount:${ACCESS_NAMESPACE}:${DEVELOPER_PREFIX}')` }],
    variables: [
      { name: 'kind', expression: 'request.resource.resource' },
      { name: 'workload', expression: `variables.kind in ${cel(WORKLOADS)}` },
      { name: 'podSpec', expression: "variables.kind == 'pods' ? object.spec : variables.kind == 'cronjobs' ? object.spec.jobTemplate.spec.template.spec : object.spec.template.spec" },
      { name: 'serviceAccount', expression: "has(variables.podSpec.serviceAccountName) && variables.podSpec.serviceAccountName != '' ? variables.podSpec.serviceAccountName : " +
        "has(variables.podSpec.serviceAccount) && variables.podSpec.serviceAccount != '' ? variables.podSpec.serviceAccount : 'default'" },
      { name: 'usable', expression: `namespaceObject != null && has(namespaceObject.metadata.annotations) && '${USABLE_ANNOTATION}' in namespaceObject.metadata.annotations ? ` +
        `namespaceObject.metadata.annotations['${USABLE_ANNOTATION}'].split(',').map(s, s.trim()) : ['']` },
      { name: 'usableAccount', expression: "variables.serviceAccount != '' && variables.serviceAccount in variables.usable" },
      { name: 'protected', expression: protectedExpression(list) },
    ],
    validations: [
      { expression: '!variables.protected', message: 'Developers never write in protected namespaces.' },
      { expression: RESTRICTED, message: 'Developers write only in namespaces that enforce Pod Security restricted.' },
      { expression: "!variables.workload || !has(variables.podSpec.serviceAccount) || variables.podSpec.serviceAccount == '' || variables.podSpec.serviceAccount == variables.serviceAccount",
        message: 'serviceAccount and serviceAccountName must agree.' },
      { expression: "!variables.workload || variables.serviceAccount == 'default' || variables.usableAccount",
        message: 'Developer workloads run as the default ServiceAccount or one the cluster owner marked developer-usable.' },
      // The ServiceAccount admission plugin injects a default-audience projected token (kube-api-access-*) into every
      // Pod before validation, exactly what automounting gives; that is allowed. A projected token for another audience
      // (for example a cloud workload-identity federation) requires a developer-usable ServiceAccount.
      { expression: '!variables.workload || variables.usableAccount || !has(variables.podSpec.volumes) || ' +
        'variables.podSpec.volumes.all(v, !has(v.projected) || !has(v.projected.sources) || v.projected.sources.all(s, !has(s.serviceAccountToken) || ' +
        "!has(s.serviceAccountToken.audience) || s.serviceAccountToken.audience == ''))",
      message: 'Developer workloads mount no projected ServiceAccount token for another audience unless their ServiceAccount is developer-usable.' },
      { expression: "variables.kind != 'services' || !has(object.spec.externalIPs) || size(object.spec.externalIPs) == 0",
        message: 'Developer Services carry no spec.externalIPs.' },
      { expression: "variables.kind != 'secrets' || !has(object.type) || object.type != 'kubernetes.io/service-account-token'",
        message: 'Developers never create ServiceAccount token Secrets.' },
    ],
  })
}

// (d) Issuer guards (OK-269 A). The Console's issuance path requests audience-, lifetime- and anchor-bound tokens;
// these policies make Kubernetes enforce exactly that, so a leaked issuer or writer credential cannot mint more.
//  1. Self tokens (the E1 openkubes-issuer-token-guard, openkubes #616, extended to the writer): every TokenRequest for
//     openkubes-system/console-issuer or console-writer, whoever asks (the owner's seed and the self-renewal),
//     carries exactly the API audience and lives at most one hour.
//  2. Issued credentials: the issuer's TokenRequests in openkubes-access are only for Console ServiceAccounts
//     (ok-dev-*, ok-super-admin), with exactly the API audience, an explicit lifetime of at most 1 h, and bound to a
//     Secret named `<serviceaccount>-cred-<32 hex>`. Kubernetes itself checks that the bound Secret exists with the
//     given UID. The issuer's Secrets there are only empty Opaque anchors of that shape, labelled with their
//     ServiceAccount; it creates and deletes them, never updates.
//  3. No ServiceAccount token Secret (a legacy, non-expiring token) in openkubes-access, whoever writes.
// UAM-3a D4: the cluster-scoped setup objects the writer may read by name.
const SETUP_CLUSTER_ROLES = ['openkubes-access-reviewer', 'openkubes-access-writer', 'openkubes-access-viewer', 'openkubes-access-editor', CLUSTER_VIEWER]
const SETUP_CLUSTER_ROLE_BINDINGS = ['openkubes-access-reviewer', 'openkubes-access-writer', 'openkubes-super-admin']
const SETUP_POLICIES = ['openkubes-access-writer-guard', 'openkubes-access-preset-guard', 'openkubes-access-developer-workloads',
  'openkubes-issuer-token-guard', 'openkubes-access-issuer-guard', 'openkubes-access-no-token-secrets']
export const ANCHOR_PATTERN = '^(ok-dev-[a-z0-9]([-a-z0-9]*[a-z0-9])?|ok-super-admin)-cred-[0-9a-f]{32}$'
const ANCHOR = ANCHOR_PATTERN
function issuerSelfTokenGuard(audience) {
  return policy('openkubes-issuer-token-guard', {
    matchConstraints: {
      namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: [SYSTEM_NAMESPACE] }] },
      resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE'], resources: ['serviceaccounts/token'] }],
    },
    matchConditions: [{ name: 'console-identity', expression: `request.name in ${cel([ISSUER, WRITER])}` }],
    validations: [
      { expression: `has(object.spec.audiences) && object.spec.audiences == ${cel([audience])}`,
        message: 'The issuer and writer tokens carry exactly the API audience.' },
      { expression: `has(object.spec.expirationSeconds) && object.spec.expirationSeconds <= ${SELF_TOKEN_MAX_SECONDS}`,
        message: 'The issuer and writer tokens live at most one hour.' },
    ],
  })
}
function issuerCredentialGuard(audience) {
  return policy('openkubes-access-issuer-guard', {
    matchConstraints: {
      namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: [ACCESS_NAMESPACE] }] },
      resourceRules: [
        { apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE'], resources: ['serviceaccounts/token'] },
        { apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE', 'DELETE'], resources: ['secrets'] },
      ],
    },
    matchConditions: [{ name: 'issuer', expression: `request.userInfo.username == 'system:serviceaccount:${SYSTEM_NAMESPACE}:${ISSUER}'` }],
    variables: [
      { name: 'token', expression: "request.resource.resource == 'serviceaccounts'" },
      { name: 'secret', expression: "request.operation == 'DELETE' ? oldObject : object" },
    ],
    validations: [
      { expression: `!variables.token || request.name.startsWith('${DEVELOPER_PREFIX}') || request.name == '${SUPER_ADMIN_SERVICE_ACCOUNT}'`,
        message: 'The issuer mints tokens only for Console ServiceAccounts.' },
      { expression: `!variables.token || (has(object.spec.audiences) && object.spec.audiences == ${cel([audience])})`,
        message: 'Issued credentials carry exactly the API audience.' },
      { expression: `!variables.token || (has(object.spec.expirationSeconds) && object.spec.expirationSeconds <= ${CREDENTIAL_MAX_SECONDS})`,
        message: 'Issued credentials live at most one hour.' },
      { expression: "!variables.token || (has(object.spec.boundObjectRef) && object.spec.boundObjectRef.kind == 'Secret' && " +
        "object.spec.boundObjectRef.apiVersion == 'v1' && has(object.spec.boundObjectRef.uid) && object.spec.boundObjectRef.uid != '' && " +
        "object.spec.boundObjectRef.name.startsWith(request.name + '-cred-') && object.spec.boundObjectRef.name.matches('" + ANCHOR + "'))",
      message: 'Issued credentials are bound to their own Console anchor Secret.' },
      { expression: "variables.token || request.operation != 'UPDATE'", message: 'The issuer never updates Secrets.' },
      { expression: "variables.token || variables.secret.metadata.name.matches('" + ANCHOR + "')",
        message: 'The issuer manages only Console anchor Secrets.' },
      { expression: "variables.token || request.operation == 'DELETE' || (has(object.type) && object.type == 'Opaque' && " +
        "(!has(object.data) || size(object.data) == 0) && has(object.metadata.labels) && 'openkubes.io/credential-anchor' in object.metadata.labels && " +
        "object.metadata.name.startsWith(object.metadata.labels['openkubes.io/credential-anchor'] + '-cred-'))",
      message: 'A Console anchor is an empty Opaque Secret labelled with its ServiceAccount.' },
    ],
  })
}
function accessTokenSecretGuard() {
  return policy('openkubes-access-no-token-secrets', {
    matchConstraints: {
      namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: [ACCESS_NAMESPACE] }] },
      resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['secrets'] }],
    },
    validations: [{ expression: "!has(object.type) || object.type != 'kubernetes.io/service-account-token'",
      message: `No ServiceAccount token Secrets in ${ACCESS_NAMESPACE}.` }],
  })
}

/**
 * The access-setup objects. `protectedNamespaces`: the installation's central list (protectedNamespaces.mjs).
 * `superAdminClusterAdmin`: the cluster owner's explicit switch for full administration by the tenant's Super Admins.
 */
export function renderAccessSetup({ protectedNamespaces = DEFAULT_PROTECTED_NAMESPACES, superAdminClusterAdmin = false, audience = API_AUDIENCE } = {}) {
  if (!validAudience(audience)) throw new Error('Invalid token audience.')
  const issuer = subject(ISSUER, SYSTEM_NAMESPACE)
  const writer = subject(WRITER, SYSTEM_NAMESPACE)
  const objects = [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: SYSTEM_NAMESPACE } },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: ACCESS_NAMESPACE } },
    sa(ISSUER, SYSTEM_NAMESPACE),
    // Issuance for the ServiceAccounts of openkubes-access (Developer and, when enabled, Super Admin): their
    // Secret-bound tokens and anchor Secrets. No RBAC verbs.
    role('credential-issuer', ACCESS_NAMESPACE, [
      { apiGroups: [''], resources: ['secrets'], verbs: ['create', 'delete'] },
      { apiGroups: [''], resources: ['serviceaccounts/token'], verbs: ['create'] },
    ]),
    roleBinding('credential-issuer', ACCESS_NAMESPACE, 'credential-issuer', issuer),
    // The issuer renews its own 1 h token (the seed is read once at start).
    role('console-issuer-renew', SYSTEM_NAMESPACE, [{ apiGroups: [''], resources: ['serviceaccounts/token'], resourceNames: [ISSUER], verbs: ['create'] }]),
    roleBinding('console-issuer-renew', SYSTEM_NAMESPACE, 'console-issuer-renew', issuer),
    // R1: yes/no reviews about mapped identities in every namespace; no object access.
    clusterRole('openkubes-access-reviewer', [{ apiGroups: ['authorization.k8s.io'], resources: ['localsubjectaccessreviews'], verbs: ['create'] }]),
    clusterRoleBinding('openkubes-access-reviewer', 'openkubes-access-reviewer', issuer),
    sa(WRITER, SYSTEM_NAMESPACE),
    // The reconcile reads back the Console ServiceAccounts (name and UID) it manages here (OK-269 C).
    role(WRITER, ACCESS_NAMESPACE, [{ apiGroups: [''], resources: ['serviceaccounts'], verbs: ['create', 'delete', 'list'] },
      // UAM-3a D4: read-only, by name, its own setup objects here (drift detection).
      { apiGroups: [RBAC], resources: ['roles', 'rolebindings'], resourceNames: ['credential-issuer', WRITER], verbs: ['get'] }]),
    roleBinding(WRITER, ACCESS_NAMESPACE, WRITER, writer),
    clusterRole('openkubes-access-writer', [
      { apiGroups: [RBAC], resources: ['rolebindings'], verbs: ['create', 'delete', 'list'] },
      // UAM-3b: ClusterRoleBindings to the cluster viewer only (`bind` on it; the writer guard fixes name, role and subject).
      { apiGroups: [RBAC], resources: ['clusterrolebindings'], verbs: ['create', 'delete', 'list'] },
      { apiGroups: [RBAC], resources: ['clusterroles'], resourceNames: [...Object.values(PRESET_ROLES), CLUSTER_VIEWER], verbs: ['bind'] },
      { apiGroups: [''], resources: ['namespaces'], verbs: ['get', 'list'] },
      // UAM-3a D4: read-only, by name, the cluster-scoped setup objects (drift detection). No other object is readable.
      { apiGroups: [RBAC], resources: ['clusterroles'], resourceNames: SETUP_CLUSTER_ROLES, verbs: ['get'] },
      { apiGroups: [RBAC], resources: ['clusterrolebindings'], resourceNames: SETUP_CLUSTER_ROLE_BINDINGS, verbs: ['get'] },
      { apiGroups: ['admissionregistration.k8s.io'], resources: ['validatingadmissionpolicies', 'validatingadmissionpolicybindings'],
        resourceNames: SETUP_POLICIES, verbs: ['get'] },
    ]),
    clusterRoleBinding('openkubes-access-writer', 'openkubes-access-writer', writer),
    role('console-writer-renew', SYSTEM_NAMESPACE, [{ apiGroups: [''], resources: ['serviceaccounts/token'], resourceNames: [WRITER], verbs: ['create'] },
      // UAM-3a D4: read-only, by name, the Console identities and their renewal grants here (drift detection).
      { apiGroups: [''], resources: ['serviceaccounts'], resourceNames: [ISSUER, WRITER], verbs: ['get'] },
      { apiGroups: [RBAC], resources: ['roles', 'rolebindings'], resourceNames: ['console-issuer-renew', 'console-writer-renew'], verbs: ['get'] }]),
    roleBinding('console-writer-renew', SYSTEM_NAMESPACE, 'console-writer-renew', writer),
    clusterRole(PRESET_ROLES.Viewer, VIEWER_RULES, { 'access.openkubes.io/preset': 'viewer' }),
    clusterRole(PRESET_ROLES.Editor, EDITOR_RULES, { 'access.openkubes.io/preset': 'editor' }),
    clusterRole(CLUSTER_VIEWER, CLUSTER_VIEWER_RULES, { 'access.openkubes.io/preset': 'cluster-viewer' }),
    ...writerGuard(protectedNamespaces),
    ...presetGuard(protectedNamespaces),
    ...developerWorkloadGuard(protectedNamespaces),
    ...issuerSelfTokenGuard(audience),
    ...issuerCredentialGuard(audience),
    ...accessTokenSecretGuard(),
  ]
  if (superAdminClusterAdmin === true) {
    objects.push(sa(SUPER_ADMIN_SERVICE_ACCOUNT, ACCESS_NAMESPACE),
      clusterRoleBinding('openkubes-super-admin', 'cluster-admin', subject(SUPER_ADMIN_SERVICE_ACCOUNT, ACCESS_NAMESPACE)))
  }
  return structuredClone(objects)
}

export const accessSetupDocuments = options => renderAccessSetup(options).map(object => JSON.stringify(object, null, 2)).join('\n---\n') + '\n'
