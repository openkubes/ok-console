# shellcheck shell=bash
# Optional native-access cluster for okdev (sourced by okdev-clusters.sh when OKDEV_NATIVE_CLUSTER is set).
#
#   NATIVE (OKDEV_NATIVE_CLUSTER)  is registered through the normal Console Pull workflow and offers
#                                  Native Kubernetes access (ADR-046 two-role) to OKDEV_NATIVE_DEVELOPER in namespace demo.
#
# The cluster carries the pilot-equivalent native RBAC: an issuer ServiceAccount that may issue tokens for the
# pre-provisioned Developer ServiceAccount and manage its anchor Secrets, a Viewer-like Role in demo, and the R1 review
# permission (create localsubjectaccessreviews in demo) so the Console can verify Developer inventory with Kubernetes.

NATIVE=${OKDEV_NATIVE_CLUSTER:-}
NATIVE_PORT=${OKDEV_NATIVE_PRODUCER_PORT:-8795}
NATIVE_ROUTE=${NATIVE:+$NATIVE-pull}
NATIVE_NS=openkubes-observer
NATIVE_READY=false
NATIVE_SA_PREFIX=dev-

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
# Issuance for the pre-provisioned Developer only: its tokens and their anchor Secrets. No RBAC verbs.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: credential-issuer, namespace: $ACCESS_NS}
rules:
- {apiGroups: [""], resources: [secrets], verbs: [create, delete]}
- {apiGroups: [""], resources: [serviceaccounts/token], resourceNames: [$sa], verbs: [create]}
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

# After the Pull registration is active: a fresh issuer seed and the native issuer profile for the Developer.
configure_native() {
  NATIVE_READY=false
  [ -n "$NATIVE" ] || return 0
  local uid intent dev sa account server profile=$KDIR/native-profiles.json
  uid=$(cat "$KDIR/$NATIVE.uid")
  intent=$(psql_admin -c "SELECT intent_id FROM ok_console.cluster_enrollments WHERE route_id = '$NATIVE_ROUTE' AND connection_method = 'Pull'
    AND activated_at IS NOT NULL AND revoked_at IS NULL AND cluster_uid = '$uid'")
  if [ -z "$intent" ] || [ "$(printf '%s\n' "$intent" | wc -l)" -ne 1 ]; then
    say "Native access: register $NATIVE in the Console first (Register Existing Cluster → Pull → $NATIVE)"; return
  fi
  dev=$(native_developer) || return
  sa=$NATIVE_SA_PREFIX$dev
  account=$(psql_admin -c "SELECT id FROM ok_identity.accounts WHERE username = '$dev' AND enabled")
  [ -n "$account" ] || { say "Native access: Local account $dev not found or disabled"; return; }
  server=$(kctl "$NATIVE" config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
  (umask 077; kctl "$NATIVE" -n openkubes-system create token console-issuer --duration 3600s > "$KDIR/native-issuer.token")
  node -e '
    const [file, routeId, clusterUid, apiServer, apiCa, clusterName, enrollmentId, issuerUid, seedFile, account, sa, saUid, namespace] = process.argv.slice(1)
    const profile = [{ routeId, clusterUid, apiServer, apiCa, nativeIssuer: { enabled: true, clusterName, enrollmentId,
      serviceAccount: { name: "console-issuer", uid: issuerUid }, seedFile, lifetimeSeconds: 3600,
      accounts: [{ providerId: "installation-local", subjectId: account, serviceAccount: { name: sa, uid: saUid }, namespace }] } }]
    require("fs").writeFileSync(file, JSON.stringify(profile, null, 2) + "\n", { mode: 0o600 })' "$profile" \
    "$NATIVE_ROUTE" "$uid" "$server" "$(kctl "$NATIVE" config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d)" \
    "$NATIVE" "$intent" "$(kctl "$NATIVE" -n openkubes-system get serviceaccount console-issuer -o jsonpath='{.metadata.uid}')" \
    "$KDIR/native-issuer.token" "$account" "$sa" "$(kctl "$NATIVE" -n "$ACCESS_NS" get serviceaccount "$sa" -o jsonpath='{.metadata.uid}')" "$DEMO_NS"
  NATIVE_READY=true
  say "Native access: enabled for $dev on $NATIVE (namespace $DEMO_NS; issuer seed valid 1 h, renewed on restart)"
}

native_env() {
  [ "$NATIVE_READY" = true ] && echo "OK_CONSOLE_KUBECONFIG_PROFILES_FILE=$KDIR/native-profiles.json"
  return 0
}
