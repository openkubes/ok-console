# shellcheck shell=bash
# Persistent local clusters for okdev (sourced by okdev.sh). See docs/development/local-dev.md.
#
#   MGMT     (ok-local-mgmt)      runs the primary catalogue Producer from the signed chart (pull, mTLS).
#   WORKLOAD (ok-local-workload)  is registered through the normal Console enrollment (Outbound) and
#                                 hosts demo workloads and the Get Kubeconfig gateway target.
#
# Clusters are created once and kept across Console restarts. okdev only manages clusters whose
# kube-system UID it recorded when it created them.

KIND_NODE_IMAGE=kindest/node@sha256:7416a61b42b1662ca6ca89f02028ac133a309a2a30ba309614e8ec94d976dc5a
# OK-171 development candidate rc.32 and the signed chart 0.5.0 (openkubes releases).
PRODUCER_IMAGE=ghcr.io/openkubes/observed-state-producer@sha256:881d4902f5de94a8717249c6a9e9632c9627ad92270f74fdfeacd1773b3a5b1a
CHART_URL=https://github.com/openkubes/openkubes/releases/download/console-observer-chart-v0.5.0/openkubes-observed-state-producer-0.5.0.tgz
CHART_SHA256=86b37f6c0bc6aa333d86a1ecd9ba06401c0700a82a6cf4daa5ea9070c47fa9c3
DEMO_IMAGE=nginxinc/nginx-unprivileged@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0

MGMT=${OKDEV_MGMT_CLUSTER:-ok-local-mgmt}
WORKLOAD=${OKDEV_WORKLOAD_CLUSTER:-ok-local-workload}
OUTBOUND_PORT=${OKDEV_OUTBOUND_PORT:-8789}
GATEWAY_PORT=${OKDEV_GATEWAY_PORT:-8790}
PRODUCER_PORT=${OKDEV_PRODUCER_PORT:-8791}
RECEIVER_HOST=host.docker.internal
CLIENT_IDENTITY=spiffe://okdev.local/$NAME/console
PRIMARY_NS=openkubes-console
OBSERVER_NS=openkubes-observer
ACCESS_NS=openkubes-access
DEMO_NS=demo
KDIR=$STATE/kind

for port in "$OUTBOUND_PORT" "$GATEWAY_PORT" "$PRODUCER_PORT"; do
  [[ $port =~ ^[0-9]+$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die "Ports must be 1024-65535."
done
[ "$(printf '%s\n' "$BFF_PORT" "$PG_PORT" "$OUTBOUND_PORT" "$GATEWAY_PORT" "$PRODUCER_PORT" | sort -u | wc -l)" -eq 5 ] ||
  die "Console, PostgreSQL, Outbound, gateway and Producer ports must all differ."
[ "$MGMT" != "$WORKLOAD" ] || die "OKDEV_MGMT_CLUSTER and OKDEV_WORKLOAD_CLUSTER must differ."

# shellcheck source=scripts/dev/okdev-native.sh
. "$ROOT/scripts/dev/okdev-native.sh"

kctl() { local c=$1; shift; kubectl --kubeconfig "$KDIR/$c.kubeconfig" --context "kind-$c" --request-timeout=20s "$@"; }
kind_exists() { kind get clusters 2>/dev/null | grep -qx "$1"; }
kind_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1-control-plane" 2>/dev/null)" = true ]; }
owned_cluster() { [ -f "$KDIR/$1.uid" ]; }

# Issue a leaf from the okdev CA: issue_leaf <file-prefix> <subject> <extendedKeyUsage> <subjectAltName>
issue_leaf() {
  local d=$STATE/tls
  # Key identifiers are required by strict verifiers such as Python 3.13+ (the Producer).
  printf '%s\n' basicConstraints=critical,CA:FALSE keyUsage=critical,digitalSignature,keyEncipherment \
    "extendedKeyUsage=$3" "subjectAltName=$4" subjectKeyIdentifier=hash authorityKeyIdentifier=keyid > "$d/$1.ext"
  openssl req -new -nodes -newkey rsa:2048 -subj "/CN=$2" -keyout "$d/$1.key" -out "$d/$1.csr" 2>/dev/null
  openssl x509 -req -days 397 -in "$d/$1.csr" -CA "$d/ca.pem" -CAkey "$d/ca.key" -CAcreateserial \
    -extfile "$d/$1.ext" -out "$d/$1.pem" 2>/dev/null
  rm -f "$d/$1.csr"
}

# The Outbound receiver reuses the Console TLS pair, so its leaf also names the address pods use.
current_leaf() { [ -f "$1" ] && openssl x509 -in "$1" -noout -text 2>/dev/null | grep -q 'Authority Key Identifier'; }
ensure_cluster_tls() {
  local d=$STATE/tls
  if ! current_leaf "$d/server.pem" ||
     ! openssl x509 -in "$d/server.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:$RECEIVER_HOST"; then
    say "re-issuing the Console certificate for 127.0.0.1 and $RECEIVER_HOST (same CA)"
    issue_leaf server 127.0.0.1 serverAuth "IP:127.0.0.1,DNS:$RECEIVER_HOST"
  fi
  current_leaf "$d/producer.pem" || issue_leaf producer 127.0.0.1 serverAuth IP:127.0.0.1
  current_leaf "$d/console-client.pem" || issue_leaf console-client okdev-console clientAuth "URI:$CLIENT_IDENTITY"
}

wait_api() {
  for _ in $(seq 1 90); do kctl "$1" get --raw /readyz >/dev/null 2>&1 && return; sleep 2; done
  die "kind cluster $1 did not become ready."
}

# ensure_cluster <name> [host port mapped to NodePort 30443]
ensure_cluster() {
  local name=$1 mapped=${2:-} extra=${3:-} config
  if kind_exists "$name"; then
    owned_cluster "$name" || die "kind cluster '$name' exists but was not created by okdev '$NAME'. Set OKDEV_MGMT_CLUSTER / OKDEV_WORKLOAD_CLUSTER."
    kind_running "$name" || { say "starting kind cluster $name"; docker start "$name-control-plane" >/dev/null; }
    kind get kubeconfig --name "$name" > "$KDIR/$name.kubeconfig"
    wait_api "$name"
    [ "$(kctl "$name" get namespace kube-system -o jsonpath='{.metadata.uid}')" = "$(cat "$KDIR/$name.uid")" ] ||
      die "kind cluster '$name' has a different identity than the one okdev created."
    return
  fi
  [ -f "$KDIR/$name.uid" ] && die "kind cluster '$name' recorded in $KDIR is gone; remove $KDIR/$name.uid to create it again."
  [ -z "$mapped" ] || ! port_busy "$mapped" || die "Port $mapped is in use; set OKDEV_PRODUCER_PORT."
  config=$KDIR/$name.kind.yaml
  printf 'kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\nnodes:\n- role: control-plane\n' > "$config"
  [ -z "$mapped" ] || printf '  extraPortMappings:\n  - {containerPort: 30443, hostPort: %s, listenAddress: 127.0.0.1, protocol: TCP}\n' "$mapped" >> "$config"
  [ -z "$extra" ] || printf '%s\n' "$extra" >> "$config"
  say "creating persistent kind cluster $name (first run takes about a minute)"
  kind create cluster --name "$name" --image "$KIND_NODE_IMAGE" --config "$config" \
    --kubeconfig "$KDIR/$name.kubeconfig" --wait 120s >> "$STATE/kind.log" 2>&1 || die "kind create failed; see $STATE/kind.log"
  wait_api "$name"
  kctl "$name" get namespace kube-system -o jsonpath='{.metadata.uid}' > "$KDIR/$name.uid"
}

kind_subnet() { docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr ' ' '\n' | grep -m1 '\.'; }

fetch_chart() {
  local chart=$KDIR/producer-chart.tgz
  if [ ! -f "$chart" ] || [ "$(shasum -a 256 "$chart" | cut -c1-64)" != "$CHART_SHA256" ]; then
    curl -fsSL "$CHART_URL" -o "$chart.tmp" || die "could not download the Producer chart"
    [ "$(shasum -a 256 "$chart.tmp" | cut -c1-64)" = "$CHART_SHA256" ] || { rm -f "$chart.tmp"; die "Producer chart digest mismatch."; }
    mv "$chart.tmp" "$chart"
  fi
}

# The primary catalogue: the signed chart in pull mode, reachable on 127.0.0.1:$PRODUCER_PORT over mTLS.
# ok-local-mgmt is the local management plane: clusterRole management reports it as the observed management plane.
ensure_primary_producer() {
  local values=$KDIR/primary-values.json stamp
  printf '{"image":"%s","clusterName":"%s","environmentId":"%s","tenantId":"%s","tls":{"existingSecret":"okdev-producer-tls","clientIdentity":"%s"},"ingress":{"from":[{"ipBlock":{"cidr":"%s"}}]},"clusterRole":"management","workloadInventory":{"%s":["openkubes-observer"]}}\n' \
    "$PRODUCER_IMAGE" "$MGMT" "$ENVIRONMENT_ID" "$TENANT_ID" "$CLIENT_IDENTITY" "$(kind_subnet)" "$PRIMARY_NS" > "$values"
  stamp=$(cat "$values" "$STATE/tls/producer.pem" | shasum -a 256 | cut -c1-64)
  [ "$(cat "$KDIR/primary.stamp" 2>/dev/null)" = "$stamp" ] && return
  say "installing the primary catalogue Producer in $MGMT"
  fetch_chart
  kctl "$MGMT" create namespace "$PRIMARY_NS" --dry-run=client -o yaml | kctl "$MGMT" apply -f - >/dev/null
  kctl "$MGMT" -n "$PRIMARY_NS" create secret generic okdev-producer-tls --from-file=tls.crt="$STATE/tls/producer.pem" \
    --from-file=tls.key="$STATE/tls/producer.key" --from-file=client-ca.crt="$STATE/tls/ca.pem" \
    --dry-run=client -o yaml | kctl "$MGMT" apply -f - >/dev/null
  helm upgrade --install openkubes-observer "$KDIR/producer-chart.tgz" --kubeconfig "$KDIR/$MGMT.kubeconfig" \
    --kube-context "kind-$MGMT" --namespace "$PRIMARY_NS" --values "$values" --wait --timeout 180s >> "$STATE/kind.log" 2>&1 ||
    die "Producer install failed; see $STATE/kind.log"
  kctl "$MGMT" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Service
metadata: {name: openkubes-observer-host, namespace: $PRIMARY_NS}
spec:
  type: NodePort
  selector: {app.kubernetes.io/instance: openkubes-observer}
  ports: [{name: https, port: 8443, targetPort: https, nodePort: 30443}]
EOF
  echo "$stamp" > "$KDIR/primary.stamp"
}

# Demo workloads and the namespace for the gateway ServiceAccount. Idempotent.
ensure_workload_base() {
  local manifest app replicas
  manifest="apiVersion: v1
kind: Namespace
metadata: {name: $DEMO_NS, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
apiVersion: v1
kind: Namespace
metadata: {name: $ACCESS_NS}"
  for app in web api; do
    replicas=1; [ "$app" = web ] && replicas=2
    manifest+="
---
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
        securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}"
  done
  printf '%s\n' "$manifest" | kctl "$WORKLOAD" apply -f - >/dev/null
}

ensure_clusters() {
  command -v kind >/dev/null && command -v kubectl >/dev/null && command -v helm >/dev/null ||
    die "kind, kubectl and helm are required for the local clusters."
  mkdir -p "$KDIR"
  ensure_cluster_tls
  ensure_cluster "$MGMT" "$PRODUCER_PORT"
  ensure_primary_producer
  ensure_cluster "$WORKLOAD"
  ensure_workload_base
  ensure_native
}

# Enrollment settings: Outbound only, with the same signed chart and image the installer verifies.
write_enrollment() {
  local routes=""
  [ -z "$NATIVE" ] || routes=",\"routes\":[$(native_route_json)]"
  printf '{"chart":{"archive":"%s","image":"%s","sha256":"%s"},"outbound":{"url":"https://%s:%s/api/cluster-connection/v0alpha1/observations","namespace":"%s","listenPort":%s,"caFile":"%s"}%s}\n' \
    "$CHART_URL" "$PRODUCER_IMAGE" "$CHART_SHA256" "$RECEIVER_HOST" "$OUTBOUND_PORT" "$OBSERVER_NS" "$OUTBOUND_PORT" "$STATE/tls/ca.pem" "$routes" > "$STATE/enrollment.json"
}

# Get Kubeconfig: enabled once the workload cluster has an active Outbound registration.
# The single gateway operator is OKDEV_GATEWAY_OPERATOR, or the only enabled Super Admin.
GATEWAY_READY=false
configure_gateway() {
  local uid row intent route cluster operator_id server issuer profile=$KDIR/gateway.json rbac=$KDIR/gateway-rbac.json
  GATEWAY_READY=false
  uid=$(cat "$KDIR/$WORKLOAD.uid")
  row=$(psql_admin -F "|" -c "SELECT intent_id, route_id, COALESCE(outbound_cluster_name, route_id) FROM ok_console.cluster_enrollments
    WHERE connection_method = 'Outbound' AND activated_at IS NOT NULL AND revoked_at IS NULL AND cluster_uid = '$uid'")
  if [ -z "$row" ]; then say "Get Kubeconfig: register $WORKLOAD in the Console first (see 'make dev-env')"; return; fi
  [ "$(printf '%s\n' "$row" | wc -l)" -eq 1 ] || { say "Get Kubeconfig: $WORKLOAD has more than one active registration"; return; }
  if [ -n "${OKDEV_GATEWAY_OPERATOR:-}" ]; then
    [[ $OKDEV_GATEWAY_OPERATOR =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "Invalid OKDEV_GATEWAY_OPERATOR."
    operator_id=$(psql_admin -c "SELECT id FROM ok_identity.accounts WHERE username = '$OKDEV_GATEWAY_OPERATOR' AND enabled")
  else
    operator_id=$(psql_admin -c "SELECT id FROM ok_identity.accounts WHERE enabled AND super_admin" | awk 'END { if (NR == 1) print }')
  fi
  [ -n "$operator_id" ] || { say "Get Kubeconfig: set OKDEV_GATEWAY_OPERATOR to one enabled Local account"; return; }
  server=$(kctl "$WORKLOAD" config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
  kctl "$WORKLOAD" config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$KDIR/workload-api-ca.pem"
  issuer=$(kctl "$WORKLOAD" get --raw /.well-known/openid-configuration | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0)).issuer)')
  IFS='|' read -r intent route cluster <<< "$row"
  node -e '
    const [file, ...v] = process.argv.slice(1)
    const keys = ["installationId","environmentId","tenantId","clusterName","routeId","namespace","clusterUid","enrollmentId","ownerApproval"]
    const p = Object.fromEntries(keys.map((k, i) => [k, v[i]]))
    Object.assign(p, { operator: { issuer: "installation-local", subject: v[9] }, apiOrigin: v[10], apiCaFile: v[11], apiLeafSha256: v[12],
      credentialFile: v[13], credentialSubject: v[14], credentialAudience: v[15] })
    require("fs").writeFileSync(file, JSON.stringify(p, null, 2) + "\n", { mode: 0o600 })' "$profile" \
    "okdev-$NAME" "$ENVIRONMENT_ID" "$TENANT_ID" "$cluster" "$route" "$DEMO_NS" "$uid" "$intent" "okdev/local" "$operator_id" \
    "$server" "$KDIR/workload-api-ca.pem" "$(api_leaf_pin "$server")" "$KDIR/gateway.token" \
    "system:serviceaccount:$ACCESS_NS:gateway" "$issuer"
  node deploy/kubernetes/ok258-access-rbac.mjs "$profile" > "$rbac.new"
  if [ -f "$rbac" ] && ! cmp -s "$rbac" "$rbac.new"; then kctl "$WORKLOAD" delete -f "$rbac" --ignore-not-found >/dev/null; fi
  kctl "$WORKLOAD" apply -f "$rbac.new" >/dev/null && mv "$rbac.new" "$rbac"
  # The Developer's own Kubernetes rights (read workloads in demo), separate from the Gateway's pods-only proxy Role.
  # R1 shows inventory rows only where these allow `list` (SelfSubjectAccessReview inside the Gateway worker).
  local user
  user=$(node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1]));const b=l.items.find(i=>i.kind==="RoleBinding");process.stdout.write(b.subjects[0].name)' "$rbac")
  kctl "$WORKLOAD" apply -f - >/dev/null <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: developer-view, namespace: $DEMO_NS}
rules:
- {apiGroups: [""], resources: [pods, events], verbs: [get, list, watch]}
- {apiGroups: [apps], resources: [deployments, replicasets], verbs: [get, list, watch]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: gateway-developer-view, namespace: $DEMO_NS}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: developer-view}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: User, name: "$user"}]
EOF
  # A fresh short-lived worker credential on every start; the worker renews it while running (OK-261).
  (umask 077; kctl "$WORKLOAD" -n "$ACCESS_NS" create token gateway --audience "$issuer" --duration 3600s > "$KDIR/gateway.token")
  GATEWAY_READY=true
  say "Get Kubeconfig: enabled for $cluster (namespace $DEMO_NS)"
}

api_leaf_pin() {
  local hostport=${1#https://}
  openssl s_client -connect "$hostport" -servername "${hostport%:*}" </dev/null 2>/dev/null |
    openssl x509 -outform der | shasum -a 256 | cut -c1-64
}

cluster_env() {
  cat <<EOF
OK_CONSOLE_OBSERVED_STATE_MODE=openkubes
OK_CONSOLE_OBSERVED_STATE_URL=https://127.0.0.1:$PRODUCER_PORT/api/console-observed-state/v0alpha2
OK_CONSOLE_OBSERVED_STATE_CA_FILE=$STATE/tls/ca.pem
OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE=$STATE/tls/console-client.pem
OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE=$STATE/tls/console-client.key
OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID=$(cat "$KDIR/$MGMT.uid")
OK_CONSOLE_ENROLLMENT_FILE=$STATE/enrollment.json
EOF
  if [ "$GATEWAY_READY" = true ]; then
    cat <<EOF
OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE=$KDIR/gateway.json
OK_CONSOLE_LOCAL_GATEWAY_PORT=$GATEWAY_PORT
OK_CONSOLE_LOCAL_GATEWAY_CA_FILE=$STATE/tls/ca.pem
EOF
  fi
  native_env
}

cluster_status() {
  local c
  for c in "$MGMT" "$WORKLOAD" ${NATIVE:+"$NATIVE"}; do
    if kind_exists "$c" && owned_cluster "$c"; then
      printf '%-15s %s\n' "$c" "$(kind_running "$c" && echo running || echo stopped)"
    else
      printf '%-15s %s\n' "$c" absent
    fi
  done
  # Reflects the running Console's settings (written on each start), not a leftover profile file.
  if grep -q '^OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE=' "$STATE/ok-local.env" 2>/dev/null; then
    echo "get kubeconfig  enabled (gateway 127.0.0.1:$GATEWAY_PORT)"
  else
    echo "get kubeconfig  not enabled (register $WORKLOAD, then make dev-restart)"
  fi
}

# Shell settings for running the Console's install command against the workload cluster.
cmd_env() {
  # OKDEV_ENV_CLUSTER selects the install target (default: the workload cluster; for example the native cluster).
  local target=${OKDEV_ENV_CLUSTER:-$WORKLOAD}
  [ "$target" = "$WORKLOAD" ] || [ "$target" = "$NATIVE" ] || die "OKDEV_ENV_CLUSTER must be the workload or native cluster."
  [ -f "$KDIR/$target.kubeconfig" ] || die "Start the environment first: make dev-up"
  # The installer runs under `node`; use the same working Node.js that okdev resolved (resolve_node).
  cat <<EOF
export PATH='$NODE_BIN':"\$PATH"
export KUBECONFIG='$KDIR/$target.kubeconfig:$KDIR/$MGMT.kubeconfig'
export NODE_EXTRA_CA_CERTS='$STATE/tls/ca.pem'
export CURL_CA_BUNDLE='$STATE/tls/ca.pem'
# current context: kind-$target. Paste the install command from the Console's Register cluster page.
EOF
}

# Delete only clusters this state directory recorded as created by okdev.
reset_clusters() {
  local c
  for c in "$MGMT" "$WORKLOAD" ${NATIVE:+"$NATIVE"}; do
    if kind_exists "$c"; then
      owned_cluster "$c" || { say "leaving kind cluster $c (not created by okdev '$NAME')"; continue; }
      if kind_running "$c" && [ "$(kctl "$c" get namespace kube-system -o jsonpath='{.metadata.uid}' 2>/dev/null)" != "$(cat "$KDIR/$c.uid")" ]; then
        say "leaving kind cluster $c (identity differs from the recorded one)"; continue
      fi
      kind delete cluster --name "$c" >/dev/null 2>&1 && say "deleted kind cluster $c"
    fi
  done
}
