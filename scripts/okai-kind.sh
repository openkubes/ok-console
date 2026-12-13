#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=$(cd "$(dirname "$0")/.." && pwd -P)
state=${OKAI_KIND_STATE_DIR:-"$HOME/Engineering/labs/okai-kind-integration"}
cluster=okai-integration
context=kind-$cluster
ns=openkubes-console
port=58776
node_image=kindest/node:v1.34.0@sha256:7416a61b42b1662ca6ca89f02028ac133a309a2a30ba309614e8ec94d976dc5a
cilium_digest=6974e74dcc01eab39385b8b8840df483ae314062c60a9e1b290df4cd38281fe0
producer_rev=a7ba55d3d7eac93debfb91d7f4b522ab5091b52f
overlay=$repo/deploy/kubernetes/labs/okai-kind
node_runner=$repo/scripts/okai-functional/node24.sh
owner=$state/owner.json
creds=$state/credentials

die() { printf 'OK AI Kind: %s\n' "$*" >&2; exit 1; }
sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
node24() { sh "$node_runner" "$@"; }
bounded() {
  node24 --input-type=module -e '
    import { spawn } from "node:child_process"
    const [seconds, command, ...args] = process.argv.slice(1)
    const child = spawn(command, args, { stdio: "inherit", detached: true })
    let interrupted = false
    let escalation
    const stop = () => {
      if (interrupted) return
      interrupted = true
      try { process.kill(-child.pid, "SIGTERM") } catch { return }
      escalation = setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL") } catch {}
      }, 3000)
    }
    const deadline = setTimeout(stop, Number(seconds) * 1000)
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, stop)
    child.once("error", (error) => { console.error(error.message); clearTimeout(deadline); process.exitCode = 1 })
    child.once("close", (code) => {
      clearTimeout(deadline)
      clearTimeout(escalation)
      process.exitCode = interrupted ? 124 : (code ?? 1)
    })
  ' -- "$@"
}

[[ "$state" = /* && ! -L "$state" ]] || die 'Use a private absolute lab directory.'
if [[ $(uname -s) = Darwin ]]; then
  export DOCKER_CONTEXT=desktop-linux
else
  export DOCKER_CONTEXT=${OKAI_KIND_DOCKER_CONTEXT:-default}
fi
unset DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export KIND_EXPERIMENTAL_PROVIDER=docker
export KUBECONFIG=$state/kubeconfig
d() { docker --context "$DOCKER_CONTEXT" "$@"; }
k() { "$kubectl" --kubeconfig "$KUBECONFIG" --context "$context" --request-timeout=15s "$@"; }
kn() { k --namespace "$ns" "$@"; }

preflight() {
  for tool in docker kind jq helm openssl curl shasum; do command -v "$tool" >/dev/null || die "Missing $tool."; done
  local endpoint
  endpoint=$(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}')
  [[ "$endpoint" == unix://* ]] || die 'This lab requires a local Docker Unix socket.'
  engine=$(d info --format '{{.ID}}')
  [[ -n "$engine" ]] || die 'Docker is unavailable.'
  [[ $(kind version) =~ ^kind[[:space:]]v0\.33\.0[[:space:]] ]] || die 'Install Kind v0.33.0.'
  mkdir -p "$state"
  [[ -O "$state" && $(node24 -p 'require("node:fs").statSync(process.argv[1]).mode & 63' "$state") = 0 ]] ||
    die 'The lab directory must be owned by this user and mode 0700.'
  kubectl=$state/tools/kubectl
}

checked_file() {
  local path=$1 url=$2 hash=$3
  if [[ ! -f "$path" ]]; then
    curl --proto '=https' -fsSL --max-time 120 --retry 2 -o "$path.download" "$url"
    [[ $(sha256 "$path.download") = "$hash" ]] || die "Checksum mismatch for ${path##*/}."
    mv "$path.download" "$path"
  fi
  [[ ! -L "$path" && -f "$path" && $(sha256 "$path") = "$hash" ]] || die "Checksum mismatch for ${path##*/}."
}

producer_file() {
  local destination=$1 hash=$2
  local path=platform/console/observed-state-producer/${destination##*/}
  local checkout=${OKAI_KIND_OBSERVER_CHECKOUT:-}
  if [[ -z "$checkout" ]]; then
    checked_file "$destination" "https://raw.githubusercontent.com/openkubes/openkubes/$producer_rev/$path" "$hash"
    return
  fi
  [[ "$checkout" = /* ]] || die 'Use an absolute Observed-State Producer checkout path.'
  if [[ ! -f "$destination" ]]; then
    git -C "$checkout" show "$producer_rev:$path" > "$destination.download" ||
      die "Producer source revision $producer_rev is unavailable in the selected checkout."
    [[ $(sha256 "$destination.download") = "$hash" ]] || die "Checksum mismatch for ${destination##*/}."
    mv "$destination.download" "$destination"
  fi
  [[ ! -L "$destination" && $(sha256 "$destination") = "$hash" ]] || die "Checksum mismatch for ${destination##*/}."
}

tooling() {
  local os arch url digest
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$(uname -m)" in x86_64) arch=amd64 ;; arm64|aarch64) arch=arm64 ;; *) die 'Unsupported architecture.' ;; esac
  mkdir -p "$state/tools" "$state/assets"
  url=https://dl.k8s.io/release/v1.34.0/bin/$os/$arch/kubectl
  if [[ ! -f "$state/tools/kubectl.sha256" ]]; then
    digest=$(curl --proto '=https' -fsSL --max-time 30 "$url.sha256")
    [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || die 'Invalid kubectl checksum.'
    printf '%s\n' "$digest" > "$state/tools/kubectl.sha256"
  fi
  checked_file "$kubectl" "$url" "$(cat "$state/tools/kubectl.sha256")"
  chmod 700 "$kubectl"
  chart=$state/assets/cilium-1.19.8.tgz
  if [[ ! -f "$chart" ]]; then
    bounded 120 helm pull cilium --repo https://helm.cilium.io --version 1.19.8 --destination "$state/assets"
  fi
  [[ ! -L "$chart" && $(sha256 "$chart") = "$cilium_digest" ]] || die 'Cilium chart checksum mismatch.'
}

identity() {
  [[ -f "$KUBECONFIG" && ! -L "$KUBECONFIG" ]] || die 'Missing private kubeconfig.'
  local server ca container label uid
  server=$(k config view --minify -o jsonpath='{.clusters[0].cluster.server}')
  [[ "$server" =~ ^https://127\.0\.0\.1:[0-9]+$ ]] || die 'Unexpected API server address.'
  ca=$(k config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
  [[ -n "$ca" ]] || die 'Missing API server CA.'
  container=$(d inspect "$cluster-control-plane" --format '{{.Id}}')
  label=$(d inspect "$container" --format '{{index .Config.Labels "io.x-k8s.kind.cluster"}}')
  [[ "$label" = "$cluster" ]] || die 'Unexpected Kind container ownership.'
  local ca_digest
  ca_digest=$(printf '%s' "$ca" | shasum -a 256 | awk '{print $1}')
  if [[ -f "$owner" ]]; then
    jq -e --arg engine "$engine" --arg server "$server" --arg ca "$ca_digest" --arg container "$container" \
      '.engine == $engine and .server == $server and .ca == $ca and .container == $container' "$owner" >/dev/null ||
      die 'Lab ownership mismatch. Refusing Kubernetes access.'
  fi
  uid=$(k get namespace kube-system -o jsonpath='{.metadata.uid}')
  [[ -n "$uid" ]] || die 'Missing Kubernetes cluster UID.'
  jq -n --arg engine "$engine" --arg server "$server" --arg ca "$ca_digest" --arg container "$container" --arg uid "$uid" \
    '{engine:$engine,server:$server,ca:$ca,container:$container,uid:$uid}'
}

owned() {
  [[ -f "$owner" && ! -L "$owner" && -x "$kubectl" ]] || die 'Missing lab ownership or tools.'
  [[ $(sha256 "$kubectl") = "$(cat "$state/tools/kubectl.sha256")" ]] || die 'Kubectl checksum mismatch.'
  local measured
  measured=$(identity) || die 'The lab identity could not be verified.'
  [[ "$measured" = "$(cat "$owner")" ]] || die 'The lab identity changed.'
}

bootstrap() {
  [[ ! -e "$owner" && ! -e "$KUBECONFIG" && ! -e "$state/bootstrap.pending" ]] ||
    die 'Existing lab state requires an ownership check.'
  local clusters cpu memory measured
  clusters=$(kind get clusters) || die 'Unable to list local Kind clusters.'
  if grep -Fxq "$cluster" <<<"$clusters"; then die 'The lab name is already in use.'; fi
  read -r cpu memory <<<"$(d info --format '{{.NCPU}} {{.MemTotal}}')"
  (( cpu >= 4 && memory >= 4294967296 )) || die 'The Docker engine needs at least four CPUs and 4 GiB.'
  cat > "$state/kind.yaml" <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  apiServerAddress: "127.0.0.1"
  disableDefaultCNI: true
nodes:
  - role: control-plane
YAML
  printf '%s\n' "$engine" > "$state/bootstrap.pending"
  bounded 300 kind create cluster --config "$state/kind.yaml" --name "$cluster" --image "$node_image" \
    --kubeconfig "$KUBECONFIG" --wait 0s || die 'Kind failed. Inspect the lab bootstrap state before any retry.'
  measured=$(identity) || die 'Unable to record the new lab identity.'
  printf '%s\n' "$measured" > "$owner"
  rm "$state/bootstrap.pending"
}

apply_secret() {
  local name=$1
  shift
  kn create secret generic "$name" --dry-run=client -o yaml "$@" | kn apply --server-side -f - >/dev/null
}

install() {
  local revision image producer_image source cert deployment
  revision=$(git -C "$repo" rev-parse HEAD)
  [[ -z $(git -C "$repo" status --porcelain) ]] || die 'Use a clean checkout when building the lab Console.'
  image=okai-kind-console:$revision
  producer_image=okai-kind-observer:$producer_rev-${revision:0:12}
  source=$state/assets/producer-$producer_rev
  mkdir -p "$source"
  producer_file "$source/app.py" ef3a468502caa2b1661bc69d554c60562283073b2ba31a6b79202a39680bf09e
  producer_file "$source/Containerfile" 0f72ce0b2951c21ea01e4533de07834b8474438408510e46c19b98d361fb80f4
  producer_file "$source/workload_inventory.py" e203a0309046e18a1b1c6c307d66b8e0679d60698d80d125f58d8b447cf01631
  chmod 644 "$source/app.py" "$source/workload_inventory.py"
  bounded 600 docker --context "$DOCKER_CONTEXT" build -t "$producer_image" --build-arg "VCS_REF=$producer_rev" -f "$source/Containerfile" "$source"
  bounded 600 docker --context "$DOCKER_CONTEXT" build -t "$image" --build-arg "VCS_REF=$revision" \
    --build-arg VITE_CONSOLE_DATA_MODE=bff --build-arg VITE_CONSOLE_AUTH_MODE=bootstrap "$repo"
  [[ $(d image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}') = "$revision" ]] ||
    die 'Unexpected Console image revision.'
  [[ $(d image inspect "$producer_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}') = "$producer_rev" ]] ||
    die 'Unexpected producer image revision.'
  owned
  bounded 240 kind load docker-image --name "$cluster" "$image" "$producer_image"
  owned
  bounded 630 helm --kubeconfig "$KUBECONFIG" --kube-context "$context" upgrade --install cilium "$chart" \
    -n kube-system --set ipam.mode=kubernetes --set kubeProxyReplacement=false \
    --set operator.replicas=1 --set image.pullPolicy=IfNotPresent --wait --timeout 10m
  bounded 190 "$kubectl" --kubeconfig "$KUBECONFIG" --context "$context" wait --for=condition=Ready nodes --all --timeout=180s
  owned
  kn apply --server-side -f - <<YAML
apiVersion: v1
kind: Namespace
metadata:
  name: $ns
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.34
YAML
  [[ -d "$creds" ]] || node24 "$repo/scripts/okai-kind-material.mjs" "$creds"
  [[ ! -L "$creds" && -f "$creds/login.json" ]] || die 'Incomplete lab credentials.'
  for cert in web observer client db; do
    openssl x509 -in "$creds/$cert.crt" -noout -checkend 3600 >/dev/null || die 'A lab certificate is expired or near expiry.'
  done
  apply_secret okai-kind-console --from-file="$creds/ca.crt" --from-file="$creds/web.crt" --from-file="$creds/web.key" \
    --from-file="$creds/client.crt" --from-file="$creds/client.key" --from-file="$creds/postgres.url" \
    --from-file="$creds/keys.json" --from-file="$creds/accounts.json" --from-file="$creds/pepper"
  apply_secret okai-kind-observer --from-file="$creds/ca.crt" --from-file="$creds/observer.crt" --from-file="$creds/observer.key"
  apply_secret okai-kind-db --from-file="$creds/db.crt" --from-file="$creds/db.key" \
    --from-file="$creds/postgres-admin" --from-file="$creds/postgres-app"
  kn create configmap okai-kind-migrations --from-file="$repo/bff/security/postgres" \
    --from-file="$overlay/009-lab-database.sh" --dry-run=client -o yaml | kn apply --server-side -f - >/dev/null
  k kustomize "$overlay" | sed \
    -e "s|ghcr.io/openkubes/ok-console@sha256:0000000000000000000000000000000000000000000000000000000000000000|$image|" \
    -e "s|okai-kind-observer:local|$producer_image|" | k apply --server-side -f -
  for deployment in okai-postgres okai-observer ok-console sample-ready; do
    bounded 190 "$kubectl" --kubeconfig "$KUBECONFIG" --context "$context" -n "$ns" rollout status \
      "deployment/$deployment" --timeout=180s
  done
}

cleanup() {
  local pid
  for pid in "${browser_pid:-}" "${forward_pid:-}"; do
    [[ -n "$pid" ]] || continue
    if jobs -pr | grep -Fxq "$pid"; then kill "$pid" 2>/dev/null || true; fi
    wait "$pid" 2>/dev/null || true
  done
  if [[ "${locked:-0}" = 1 ]]; then rmdir "$state/change.lock"; fi
}

lock() {
  mkdir "$state/change.lock" || die 'A lab lifecycle command is active or was interrupted.'
  locked=1
}

start_forward() {
  local chosen_port=$1 attempt
  "$kubectl" --kubeconfig "$KUBECONFIG" --context "$context" -n "$ns" port-forward \
    --pod-running-timeout=15s --address=127.0.0.1 service/ok-console "$chosen_port:8787" > "$state/forward-$chosen_port.log" 2>&1 &
  forward_pid=$!
  for ((attempt=0; attempt<25; attempt++)); do
    kill -0 "$forward_pid" 2>/dev/null || die "The loopback forward failed. See forward-$chosen_port.log."
    if grep -Fxq "Forwarding from 127.0.0.1:$chosen_port -> 8787" "$state/forward-$chosen_port.log"; then return; fi
    sleep 1
  done
  die 'Timed out waiting for the loopback forward.'
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
preflight
case "${1:-}" in
  up)
    lock
    node24 --input-type=module -e '
      import { createServer } from "node:net"
      const port = Number(process.argv[1])
      const probe = createServer()
      probe.once("error", () => { process.exitCode = 1 })
      probe.listen(port, "127.0.0.1", () => probe.close())
    ' "$port" || die 'The Console loopback port is already in use.'
    tooling
    if [[ -f "$owner" ]]; then owned; else bootstrap; fi
    install
    owned
    start_forward "$port"
    curl --noproxy '*' --silent --show-error --fail --max-time 10 --cacert "$creds/web.crt" "https://127.0.0.1:$port/health/ready" >/dev/null
    rmdir "$state/change.lock"
    locked=0
    printf 'OK AI Kind Console: https://127.0.0.1:%s/#/workloads\n' "$port"
    if [[ "${OKAI_KIND_OPEN_BROWSER:-1}" = 1 ]]; then
      sh "$node_runner" "$repo/scripts/okai-kind-browser.mjs" "$creds" open > "$state/browser.log" 2>&1 &
      browser_pid=$!
      for ((attempt=0; attempt<35; attempt++)); do
        kill -0 "$browser_pid" 2>/dev/null || die 'The managed Chromium session failed. See browser.log.'
        if grep -Fxq 'Authenticated Kind Lab Workloads are open.' "$state/browser.log"; then break; fi
        sleep 1
      done
      [[ "$attempt" -lt 35 ]] || die 'Timed out waiting for the authenticated Chromium session.'
      printf 'Authenticated Kind Lab Workloads are open.\n'
    fi
    wait "$forward_pid"
    ;;
  status)
    if [[ ! -e "$owner" && ! -e "$KUBECONFIG" && ! -e "$state/bootstrap.pending" ]]; then
      printf 'No owned OK AI Kind cluster.\n'; exit 0
    fi
    owned
    k get nodes
    kn get deployments
    if curl --noproxy '*' --silent --fail --max-time 3 --cacert "$creds/web.crt" "https://127.0.0.1:$port/health/ready" >/dev/null; then
      printf 'OK AI Kind Console: https://127.0.0.1:%s/#/workloads\n' "$port"
    else
      printf 'Console loopback forward is unavailable.\n'
    fi
    ;;
  test)
    lock
    owned
    kn wait --for=condition=Available deployment/ok-console deployment/okai-observer deployment/okai-postgres deployment/sample-ready --timeout=10s
    bash "$repo/scripts/okai-kind-check.sh" "$kubectl" "$KUBECONFIG" "$context" "$creds"
    ;;
  down)
    lock
    owned
    bounded 120 kind delete cluster --name "$cluster" --kubeconfig "$KUBECONFIG"
    remaining=$(d ps -aq --filter "label=io.x-k8s.kind.cluster=$cluster")
    [[ -z "$remaining" ]] || die 'The lab Kubernetes containers remain.'
    mv "$owner" "$state/last-removed-owner.json"
    node24 -e 'const fs = require("node:fs"); fs.rmSync(process.argv[1], { recursive: true, force: true }); fs.rmSync(process.argv[2], { force: true })' "$creds" "$KUBECONFIG"
    printf 'Owned OK AI cluster removed.\n'
    ;;
  *) die 'Select up, status, test, or down.' ;;
esac
