# shellcheck shell=bash
# Optional native-access cluster for okdev (sourced by okdev-clusters.sh when OKDEV_NATIVE_CLUSTER is set).
#
#   NATIVE (OKDEV_NATIVE_CLUSTER)  is registered through the normal Console workflow (Outbound or Pull) and offers
#                                  Native Kubernetes access (ADR-046 two-role) to OKDEV_NATIVE_DEVELOPER in namespace demo.
#
# The cluster carries the cluster owner's "access setup" (ADR-046 amendment, final access model), rendered by
# scripts/access-setup.mjs (bff/accessAssignments/accessSetup.mjs) and applied with okdev's kind admin kubeconfig, i.e.
# the owner's credential:
#   - the Console issuer (openkubes-system/console-issuer): mints Secret-bound tokens for ServiceAccounts in
#     openkubes-access, renews its own token, asks LocalSubjectAccessReview in every namespace (R1);
#   - the bounded Console writer (openkubes-system/console-writer): ServiceAccounts in openkubes-access, RoleBindings in
#     any non-protected namespace that bind only openkubes-access-viewer / openkubes-access-editor, reads namespaces and
#     bindings; ClusterRoleBindings only to the read-only openkubes-access-cluster-viewer (UAM-3b, all-namespaces
#     assignments); no Role/ClusterRole writes, no escalate;
#   - the pinned Viewer and Editor presets and three admission policies (writer guard, preset guard, Developer-workload
#     guard);
#   - OKDEV_SUPERADMIN_CLUSTER_ADMIN=true (the owner's explicit switch): cluster-admin bound to
#     openkubes-access/ok-super-admin, and the native profile's `superAdmin` mapping, so every enabled Super Admin gets a
#     full-administration kubeconfig. Unset or false: okdev removes that binding and ServiceAccount (their kubeconfigs
#     stop working) and Super Admins use normal assignments.
# Plus the demo fixture: namespace demo (Pod Security restricted), the file-mapped Developer ServiceAccount ok-dev-<name>
# with a small read Role in demo, and two demo Deployments.

NATIVE=${OKDEV_NATIVE_CLUSTER:-}
NATIVE_PORT=${OKDEV_NATIVE_PRODUCER_PORT:-8795}
NATIVE_ROUTE=${NATIVE:+$NATIVE-pull}
NATIVE_NS=openkubes-observer
NATIVE_READY=false
NATIVE_SA_PREFIX=ok-dev-
NATIVE_WRITER=console-writer
NATIVE_SUPER_ADMIN=ok-super-admin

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
metadata: {name: $NATIVE_NS}
---
apiVersion: v1
kind: Namespace
metadata: {name: $ACCESS_NS}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: $sa, namespace: $ACCESS_NS}
automountServiceAccountToken: false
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
# The Pull Producer the installer deploys, reachable from the Console on 127.0.0.1:$NATIVE_PORT.
apiVersion: v1
kind: Service
metadata: {name: openkubes-observer-host, namespace: $NATIVE_NS}
spec:
  type: NodePort
  selector: {app.kubernetes.io/instance: openkubes-observer}
  ports: [{name: https, port: 8443, targetPort: https, nodePort: 30443}]
YAML
  native_access_setup
  native_demo_workloads
}

native_super_admin() { [ "${OKDEV_SUPERADMIN_CLUSTER_ADMIN:-false}" = true ]; }

# The cluster owner's access setup (same objects as docs/install/access-setup.md), applied with the owner's credential.
native_access_setup() {
  local flag=()
  native_super_admin && flag=(--super-admin-cluster-admin)
  node scripts/access-setup.mjs ${flag[@]+"${flag[@]}"} | kctl "$NATIVE" apply -f - >/dev/null
  if ! native_super_admin; then
    # The switch is off: no full-administration binding may remain (deleting the ServiceAccount ends its kubeconfigs).
    kctl "$NATIVE" delete clusterrolebinding openkubes-super-admin --ignore-not-found >/dev/null
    kctl "$NATIVE" -n "$ACCESS_NS" delete serviceaccount "$NATIVE_SUPER_ADMIN" --ignore-not-found >/dev/null
  fi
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
  local uid row intent method route name route_id dev sa account server super_uid="" profile=$KDIR/native-profiles.json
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
  if native_super_admin; then
    super_uid=$(kctl "$NATIVE" -n "$ACCESS_NS" get serviceaccount "$NATIVE_SUPER_ADMIN" -o jsonpath='{.metadata.uid}')
  fi
  (umask 077; kctl "$NATIVE" -n openkubes-system create token console-issuer --duration 3600s > "$KDIR/native-issuer.token"
    kctl "$NATIVE" -n openkubes-system create token "$NATIVE_WRITER" --duration 3600s > "$KDIR/native-writer.token")
  node -e '
    const [file, routeId, clusterUid, apiServer, apiCa, clusterName, enrollmentId, issuerUid, seedFile, account, sa, saUid, namespace,
      writerName, writerUid, writerSeed, superUid] = process.argv.slice(1)
    const profile = [{ routeId, clusterUid, apiServer, apiCa, nativeIssuer: { enabled: true, clusterName, enrollmentId,
      serviceAccount: { name: "console-issuer", uid: issuerUid }, seedFile, lifetimeSeconds: 3600,
      accounts: [{ providerId: "installation-local", subjectId: account, serviceAccount: { name: sa, uid: saUid }, namespace }],
      writer: { serviceAccount: { name: writerName, uid: writerUid }, seedFile: writerSeed },
      ...(superUid ? { superAdmin: { serviceAccount: { name: "ok-super-admin", uid: superUid } } } : {}) } }]
    require("fs").writeFileSync(file, JSON.stringify(profile, null, 2) + "\n", { mode: 0o600 })' "$profile" \
    "$route_id" "$uid" "$server" "$(kctl "$NATIVE" config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d)" \
    "$name" "$intent" "$(kctl "$NATIVE" -n openkubes-system get serviceaccount console-issuer -o jsonpath='{.metadata.uid}')" \
    "$KDIR/native-issuer.token" "$account" "$sa" "$(kctl "$NATIVE" -n "$ACCESS_NS" get serviceaccount "$sa" -o jsonpath='{.metadata.uid}')" "$DEMO_NS" \
    "$NATIVE_WRITER" "$(kctl "$NATIVE" -n openkubes-system get serviceaccount "$NATIVE_WRITER" -o jsonpath='{.metadata.uid}')" "$KDIR/native-writer.token" \
    "$super_uid"
  NATIVE_READY=true
  say "Native access: enabled for $dev on cluster-$name ($method registration; namespace $DEMO_NS; issuer seed valid 1 h, renewed on restart)"
  say "Access assignment: writer $NATIVE_WRITER on cluster-$name binds Viewer/Editor in non-protected namespaces (Users → Cluster access)"
  if [ -n "$super_uid" ]; then
    say "Full administration: enabled by cluster owner (OKDEV_SUPERADMIN_CLUSTER_ADMIN=true): Super Admins get a cluster-admin kubeconfig"
  else
    say "Full administration: not enabled (set OKDEV_SUPERADMIN_CLUSTER_ADMIN=true to bind cluster-admin to $NATIVE_SUPER_ADMIN)"
  fi
}

native_env() {
  [ "$NATIVE_READY" = true ] && echo "OK_CONSOLE_KUBECONFIG_PROFILES_FILE=$KDIR/native-profiles.json"
  return 0
}
