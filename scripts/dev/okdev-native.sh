# shellcheck shell=bash
# Optional native-access cluster for okdev (sourced by okdev-clusters.sh when OKDEV_NATIVE_CLUSTER is set).
#
#   NATIVE (OKDEV_NATIVE_CLUSTER)  is registered through the normal Console workflow (Outbound or Pull) and offers
#                                  Native Kubernetes access (ADR-046 two-role) to OKDEV_NATIVE_DEVELOPER in namespace demo.
#
# The cluster carries the pilot-equivalent native RBAC: an issuer ServiceAccount that may issue tokens for the
# pre-provisioned Developer ServiceAccount and manage its anchor Secrets, a Viewer-like Role in demo, and the R1 review
# permission (create localsubjectaccessreviews in demo) so the Console can verify Developer inventory with Kubernetes.
#
# ADR-046 amendment (GitOps optional, I2a): the cluster also carries the bounded Console writer (console-writer in
# openkubes-system) for direct access assignments by a Super Admin. It may create/delete ServiceAccounts in
# openkubes-access and RoleBindings in demo only, and bind only the preset ClusterRole openkubes-viewer; no
# ClusterRoleBindings, no Role/ClusterRole writes, no escalate. An admission policy (the guard) rejects any writer
# request outside that shape. The issuer may mint tokens for any ServiceAccount in openkubes-access (only Developer
# ServiceAccounts live there), so Console-owned ServiceAccounts need no per-account RBAC change.

NATIVE=${OKDEV_NATIVE_CLUSTER:-}
NATIVE_PORT=${OKDEV_NATIVE_PRODUCER_PORT:-8795}
NATIVE_ROUTE=${NATIVE:+$NATIVE-pull}
NATIVE_NS=openkubes-observer
NATIVE_READY=false
NATIVE_SA_PREFIX=dev-
NATIVE_WRITER=console-writer
NATIVE_VIEWER=openkubes-viewer

native_kind_extra() {
  printf '%s\n' 'kubeadmConfigPatches:' '- |' '  kind: ClusterConfiguration' '  apiServer:' '    extraArgs:' \
    '      service-account-max-token-expiration: "24h"' '      service-account-extend-token-expiration: "false"'
}

native_developer() { [[ ${OKDEV_NATIVE_DEVELOPER:-} =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]] && printf '%s' "$OKDEV_NATIVE_DEVELOPER"; }

ensure_native() {
  [ -n "$NATIVE" ] || return 0
  [ "$NATIVE" != "$MGMT" ] && [ "$NATIVE" != "$WORKLOAD" ] || die "OKDEV_NATIVE_CLUSTER must differ from the other clusters."
  local dev sa
  dev=$(native_developer) || die "Set OKDEV_NATIVE_DEVELOPER to the Local username that gets Native access (lowercase DNS label)."
  sa=$NATIVE_SA_PREFIX$dev
  ensure_cluster "$NATIVE" "$NATIVE_PORT" "$(native_kind_extra)"
  kctl "$NATIVE" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Namespace
metadata: {name: $DEMO_NS, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
apiVersion: v1
kind: Namespace
metadata: {name: $ACCESS_NS}
---
apiVersion: v1
kind: Namespace
metadata: {name: openkubes-system}
---
apiVersion: v1
kind: Namespace
metadata: {name: $NATIVE_NS}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: console-issuer, namespace: openkubes-system}
automountServiceAccountToken: false
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: $sa, namespace: $ACCESS_NS}
automountServiceAccountToken: false
---
# Issuance for the Developer ServiceAccounts of openkubes-access (file-mapped and Console-owned): their tokens and
# anchor Secrets. No RBAC verbs.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: credential-issuer, namespace: $ACCESS_NS}
rules:
- {apiGroups: [""], resources: [secrets], verbs: [create, delete]}
- {apiGroups: [""], resources: [serviceaccounts/token], verbs: [create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: credential-issuer, namespace: $ACCESS_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: credential-issuer}
subjects: [{kind: ServiceAccount, name: console-issuer, namespace: openkubes-system}]
---
# R1: the Console may ask Kubernetes what the Developer may list in demo (no object access).
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: console-r1-review, namespace: $DEMO_NS}
rules:
- {apiGroups: [authorization.k8s.io], resources: [localsubjectaccessreviews], verbs: [create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: console-r1-review, namespace: $DEMO_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: console-r1-review}
subjects: [{kind: ServiceAccount, name: console-issuer, namespace: openkubes-system}]
---
# The Developer's Kubernetes rights: read workloads in demo only.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: developer-view, namespace: $DEMO_NS}
rules:
- {apiGroups: [""], resources: [pods, pods/log, events], verbs: [get, list, watch]}
- {apiGroups: [apps], resources: [deployments, replicasets], verbs: [get, list, watch]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: developer-view, namespace: $DEMO_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: developer-view}
subjects: [{kind: ServiceAccount, name: $sa, namespace: $ACCESS_NS}]
---
$(native_writer_yaml)
---
# The Pull Producer the installer deploys, reachable from the Console on 127.0.0.1:$NATIVE_PORT.
apiVersion: v1
kind: Service
metadata: {name: openkubes-observer-host, namespace: $NATIVE_NS}
spec:
  type: NodePort
  selector: {app.kubernetes.io/instance: openkubes-observer}
  ports: [{name: https, port: 8443, targetPort: https, nodePort: 30443}]
YAML
  native_demo_workloads
}

# The bounded writer, the Viewer preset and the admission guard (also used standalone by the RBAC qualification).
native_writer_yaml() {
  cat <<YAML
apiVersion: v1
kind: ServiceAccount
metadata: {name: $NATIVE_WRITER, namespace: openkubes-system}
automountServiceAccountToken: false
---
# ADR-046 §4 Viewer preset: read workloads, logs and events.
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: $NATIVE_VIEWER, labels: {access.openkubes.io/preset: viewer}}
rules:
- {apiGroups: [""], resources: [pods, pods/log, events], verbs: [get, list, watch]}
- {apiGroups: [apps], resources: [deployments, replicasets], verbs: [get, list, watch]}
---
# Writer: Developer ServiceAccounts in openkubes-access only.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: console-writer, namespace: $ACCESS_NS}
rules:
- {apiGroups: [""], resources: [serviceaccounts], verbs: [create, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: console-writer, namespace: $ACCESS_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: console-writer}
subjects: [{kind: ServiceAccount, name: $NATIVE_WRITER, namespace: openkubes-system}]
---
# Writer: RoleBindings in the allowed namespace ($DEMO_NS), binding only the Viewer preset.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: console-writer, namespace: $DEMO_NS}
rules:
- {apiGroups: [rbac.authorization.k8s.io], resources: [rolebindings], verbs: [create, delete]}
- {apiGroups: [rbac.authorization.k8s.io], resources: [clusterroles], resourceNames: [$NATIVE_VIEWER], verbs: [bind]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: console-writer, namespace: $DEMO_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: console-writer}
subjects: [{kind: ServiceAccount, name: $NATIVE_WRITER, namespace: openkubes-system}]
---
# Writer: renew its own token (like the issuer seed, 1 h, renewed by the BFF).
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: console-writer-renew, namespace: openkubes-system}
rules:
- {apiGroups: [""], resources: [serviceaccounts/token], resourceNames: [$NATIVE_WRITER], verbs: [create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: console-writer-renew, namespace: openkubes-system}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: console-writer-renew}
subjects: [{kind: ServiceAccount, name: $NATIVE_WRITER, namespace: openkubes-system}]
---
# Admission guard (ADR-046 §4.1): whatever RBAC allows, a writer request must be a Console-labelled Developer
# ServiceAccount, or a Console-labelled RoleBinding of exactly that ServiceAccount to the Viewer preset.
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: {name: openkubes-access-writer-guard}
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
    - {apiGroups: [""], apiVersions: ["*"], operations: [CREATE, UPDATE, DELETE], resources: [serviceaccounts]}
    - {apiGroups: [rbac.authorization.k8s.io], apiVersions: ["*"], operations: [CREATE, UPDATE, DELETE], resources: [rolebindings]}
  matchConditions:
  - {name: writer, expression: "request.userInfo.username == 'system:serviceaccount:openkubes-system:$NATIVE_WRITER'"}
  variables:
  - {name: target, expression: "request.operation == 'DELETE' ? oldObject : object"}
  - name: console
    expression: "has(variables.target.metadata.labels) && 'access.openkubes.io/managed-by' in variables.target.metadata.labels && variables.target.metadata.labels['access.openkubes.io/managed-by'] == 'console' && variables.target.metadata.name.startsWith('ok-dev-')"
  validations:
  - expression: "request.operation != 'UPDATE'"
    message: The Console writer never updates access objects.
  - expression: "variables.console"
    message: The Console writer manages only Console-labelled ok-dev-* objects.
  - expression: "request.resource.resource != 'serviceaccounts' || request.namespace == '$ACCESS_NS'"
    message: Developer ServiceAccounts live in $ACCESS_NS only.
  - expression: >-
      request.resource.resource != 'rolebindings' || request.operation == 'DELETE' ||
      (variables.target.roleRef.kind == 'ClusterRole' && variables.target.roleRef.name == '$NATIVE_VIEWER' &&
       size(variables.target.subjects) == 1 && variables.target.subjects[0].kind == 'ServiceAccount' &&
       variables.target.subjects[0].namespace == '$ACCESS_NS' && variables.target.subjects[0].name == variables.target.metadata.name)
    message: A Console RoleBinding binds exactly its own Developer ServiceAccount to a preset ClusterRole.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: {name: openkubes-access-writer-guard}
spec:
  policyName: openkubes-access-writer-guard
  validationActions: [Deny]
YAML
}

native_demo_workloads() {
  local app replicas manifest=""
  for app in web api; do
    replicas=1; [ "$app" = web ] && replicas=2
    manifest+="---
apiVersion: apps/v1
kind: Deployment
metadata: {name: $app, namespace: $DEMO_NS, labels: {app: $app}}
spec:
  replicas: $replicas
  selector: {matchLabels: {app: $app}}
  template:
    metadata: {labels: {app: $app}}
    spec:
      securityContext: {runAsNonRoot: true, seccompProfile: {type: RuntimeDefault}}
      containers:
      - name: $app
        image: $DEMO_IMAGE
        ports: [{containerPort: 8080}]
        resources: {requests: {cpu: 5m, memory: 16Mi}, limits: {cpu: 100m, memory: 64Mi}}
        securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
"
  done
  printf '%s' "$manifest" | kctl "$NATIVE" apply -f - >/dev/null
}

# The Pull route of the native cluster, UID-pinned, observing the demo Deployments (Console client = existing okdev client).
native_route_json() {
  [ -n "$NATIVE" ] || return 0
  printf '{"id":"%s","clusterName":"%s","namespace":"%s","endpoint":"https://127.0.0.1:%s/api/console-observed-state/v0alpha2","expectedClusterUid":"%s","clientIdentity":"%s","clientCaFile":"%s","clientCertificateFile":"%s","clientKeyFile":"%s","ingressPeers":[{"ipBlock":{"cidr":"%s"}}],"workloadInventory":{"%s":["web","api"]}}' \
    "$NATIVE_ROUTE" "$NATIVE" "$NATIVE_NS" "$NATIVE_PORT" "$(cat "$KDIR/$NATIVE.uid")" "$CLIENT_IDENTITY" "$STATE/tls/ca.pem" \
    "$STATE/tls/console-client.pem" "$STATE/tls/console-client.key" "$(kind_subnet)" "$DEMO_NS"
}

# After the cluster is registered (Pull or Outbound) and active: a fresh issuer seed and the native issuer profile for the
# Developer. The profile binds to the single active enrollment of the native cluster's UID in this environment and
# tenant. Its cluster name is the visible cluster's: the Pull route's ($NATIVE), or the Outbound cluster name.
configure_native() {
  NATIVE_READY=false
  [ -n "$NATIVE" ] || return 0
  local uid row intent method route name route_id dev sa account server profile=$KDIR/native-profiles.json
  uid=$(cat "$KDIR/$NATIVE.uid")
  row=$(psql_admin -F "|" -c "SELECT intent_id, connection_method, route_id, COALESCE(outbound_cluster_name, route_id)
    FROM ok_console.cluster_enrollments WHERE cluster_uid = '$uid' AND environment_id = '$ENVIRONMENT_ID' AND tenant_id = '$TENANT_ID'
      AND activated_at IS NOT NULL AND revoked_at IS NULL")
  if [ -z "$row" ]; then
    say "Native access: register $NATIVE in the Console first (Register Existing Cluster → Outbound or Pull)"; return
  fi
  [ "$(printf '%s\n' "$row" | wc -l)" -eq 1 ] || { say "Native access: $NATIVE has more than one active registration"; return; }
  IFS='|' read -r intent method route name <<<"$row"
  if [ "$method" = Pull ]; then
    [ "$route" = "$NATIVE_ROUTE" ] || { say "Native access: $NATIVE is registered on an unexpected Pull route ($route)"; return; }
    route_id=$NATIVE_ROUTE name=$NATIVE
  elif [ "$name" = "$NATIVE" ]; then
    # An Outbound registration under the Pull route's cluster name is declared through that Pull route.
    route_id=$NATIVE_ROUTE
  else
    route_id=$name
  fi
  [[ $name =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || { say "Native access: unexpected cluster name for $NATIVE"; return; }
  dev=$(native_developer) || return
  sa=$NATIVE_SA_PREFIX$dev
  account=$(psql_admin -c "SELECT id FROM ok_identity.accounts WHERE username = '$dev' AND enabled")
  [ -n "$account" ] || { say "Native access: Local account $dev not found or disabled"; return; }
  server=$(kctl "$NATIVE" config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
  (umask 077; kctl "$NATIVE" -n openkubes-system create token console-issuer --duration 3600s > "$KDIR/native-issuer.token"
    kctl "$NATIVE" -n openkubes-system create token "$NATIVE_WRITER" --duration 3600s > "$KDIR/native-writer.token")
  node -e '
    const [file, routeId, clusterUid, apiServer, apiCa, clusterName, enrollmentId, issuerUid, seedFile, account, sa, saUid, namespace,
      writerName, writerUid, writerSeed] = process.argv.slice(1)
    const profile = [{ routeId, clusterUid, apiServer, apiCa, nativeIssuer: { enabled: true, clusterName, enrollmentId,
      serviceAccount: { name: "console-issuer", uid: issuerUid }, seedFile, lifetimeSeconds: 3600,
      accounts: [{ providerId: "installation-local", subjectId: account, serviceAccount: { name: sa, uid: saUid }, namespace }],
      writer: { serviceAccount: { name: writerName, uid: writerUid }, seedFile: writerSeed, namespaces: [namespace] } } }]
    require("fs").writeFileSync(file, JSON.stringify(profile, null, 2) + "\n", { mode: 0o600 })' "$profile" \
    "$route_id" "$uid" "$server" "$(kctl "$NATIVE" config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d)" \
    "$name" "$intent" "$(kctl "$NATIVE" -n openkubes-system get serviceaccount console-issuer -o jsonpath='{.metadata.uid}')" \
    "$KDIR/native-issuer.token" "$account" "$sa" "$(kctl "$NATIVE" -n "$ACCESS_NS" get serviceaccount "$sa" -o jsonpath='{.metadata.uid}')" "$DEMO_NS" \
    "$NATIVE_WRITER" "$(kctl "$NATIVE" -n openkubes-system get serviceaccount "$NATIVE_WRITER" -o jsonpath='{.metadata.uid}')" "$KDIR/native-writer.token"
  NATIVE_READY=true
  say "Native access: enabled for $dev on cluster-$name ($method registration; namespace $DEMO_NS; issuer seed valid 1 h, renewed on restart)"
  say "Direct access assignment: writer $NATIVE_WRITER on cluster-$name may bind $NATIVE_VIEWER in $DEMO_NS (Users → Cluster access)"
}

native_env() {
  [ "$NATIVE_READY" = true ] && echo "OK_CONSOLE_KUBECONFIG_PROFILES_FILE=$KDIR/native-profiles.json"
  return 0
}
