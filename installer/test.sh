#!/bin/sh
# Tests for installer/ok-console.sh with stub docker, kind, helm and kubectl (no Docker needed).
#   sh installer/test.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
pass=0 fail=0
ok() { pass=$((pass + 1)); echo "ok   $*"; }
no() { fail=$((fail + 1)); echo "FAIL $*"; }
check() { name=$1; shift; if "$@"; then ok "$name"; else no "$name"; fi; }
has() { case "$1" in *"$2"*) return 0;; esac; return 1; }

# setup HOME BIN with stubs; behaviour via files in $HOME/stub/
setup() {
  h=$(mktemp -d); b=$h/bin; mkdir -p "$b" "$h/stub" "$h/.kube"
  echo 'apiVersion: v1 # existing user config' > "$h/.kube/config"
  for t in docker kind helm kubectl; do
    cat > "$b/$t" <<EOF
#!/bin/sh
echo "$t \$*" >> "$h/stub/calls"
case "$t \$1" in
  "docker info") [ ! -f "$h/stub/docker-down" ] ;;
  "kind get") [ -f "$h/stub/cluster-exists" ] && echo ok-console; exit 0 ;;
  "kind create") exit \$( [ -f "$h/stub/kind-fail" ] && echo 1 || echo 0 ) ;;
  "helm install") echo "HELM-NOTES kubectl -n openkubes port-forward"; [ ! -f "$h/stub/helm-fail" ] ;;
  "helm list") if [ -f "$h/stub/release" ]; then cat "$h/stub/release"; else echo "[]"; fi ;;
  *) case "$t \$*" in
       *"get storageclass"*) [ -f "$h/stub/no-default-sc" ] && echo "standard rancher.io/local-path" || echo "standard (default) rancher.io/local-path" ;;
     esac ;;
esac
EOF
    chmod +x "$b/$t"
  done
}
run() { HOME=$h PATH="$b:/usr/bin:/bin" sh "$here/ok-console.sh" "$@" 2>&1; }

check "shell syntax" sh -n "$here/ok-console.sh"

setup; rm "$b/kind"
out=$(sh -c 'HOME=$1 PATH="$2:/usr/bin:/bin" sh "$3" 2>&1; echo "parent continues"' _ "$h" "$b" "$here/ok-console.sh")
check "missing kind: actionable STOP" has "$out" "kind is required: https://kind.sigs.k8s.io"
check "a STOP never ends the calling shell" has "$out" "parent continues"
rm -rf "$h"

setup; touch "$h/stub/docker-down"; out=$(run)
check "Docker daemon down: STOP" has "$out" "Docker daemon is not reachable"
rm -rf "$h"

setup; out=$(run); rc=$?; calls=$(cat "$h/stub/calls")
check "fresh install succeeds" test "$rc" -eq 0
check "creates kind cluster with its own kubeconfig" has "$calls" "kind create cluster --name ok-console --kubeconfig $h/.kube/ok-console --wait 120s"
check "installs the official chart, pinned version" has "$calls" "helm install ok-console oci://ghcr.io/openkubes/charts/ok-console --version 1.5.0 --namespace openkubes --create-namespace --wait --timeout 10m --kubeconfig $h/.kube/ok-console"
check "waits for the Console rollout" has "$calls" "kubectl --kubeconfig $h/.kube/ok-console -n openkubes rollout status deploy/ok-console-console --timeout=5m"
check "user's ~/.kube/config untouched" grep -qx 'apiVersion: v1 # existing user config' "$h/.kube/config"
check "no command uses the default kubeconfig" sh -c '! grep -E "^(kubectl|helm) " "$1" | grep -v -- "--kubeconfig"' _ "$h/stub/calls"
check "Helm's own notes (default kubeconfig) are not shown" sh -c 'case "$1" in *HELM-NOTES*) exit 1;; esac; exit 0' _ "$out"
check "prints the CA export with the right kubeconfig" has "$out" "--kubeconfig $h/.kube/ok-console -n openkubes get secret ok-console-tls -o jsonpath='{.data.ca\\.crt}'"
check "prints port-forward and setup code commands" sh -c 'case "$1" in *"port-forward svc/ok-console-console 8443:8787"*"setupCode.mjs"*"kind delete cluster --name ok-console"*) exit 0;; esac; exit 1' _ "$out"
rm -rf "$h"

setup; touch "$h/stub/cluster-exists"; out=$(run); calls=$(cat "$h/stub/calls")
check "existing cluster is reused, not recreated" sh -c 'case "$1" in *"kind create"*) exit 1;; *"kind export kubeconfig --name ok-console --kubeconfig"*) exit 0;; esac; exit 1' _ "$calls"
rm -rf "$h"

setup; touch "$h/stub/no-default-sc"; out=$(run); calls=$(cat "$h/stub/calls")
check "no default StorageClass: STOP before Helm" sh -c 'case "$1" in *"no default StorageClass"*) case "$2" in *"helm install"*) exit 1;; esac; exit 0;; esac; exit 1' _ "$out" "$calls"
rm -rf "$h"

setup; touch "$h/stub/helm-fail"; out=$(run)
check "Helm failure: actionable STOP" has "$out" "helm could not install the Console"
rm -rf "$h"

setup; touch "$h/stub/kind-fail"; out=$(run)
check "kind failure: STOP" has "$out" "kind could not create the cluster"
rm -rf "$h"

setup; out=$(run --version 0.1.5 --cluster lab2); calls=$(cat "$h/stub/calls")
check "--version and --cluster are honoured" sh -c 'case "$1" in *"--name lab2 --kubeconfig"*"--version 0.1.5"*) exit 0;; esac; exit 1' _ "$calls"
out=$(run --version 'x;rm' ); check "invalid version refused" has "$out" "version must look like"
out=$(run --cluster 'Bad_Name'); check "invalid cluster name refused" has "$out" "cluster name must start"
out=$(sh -c 'cat "$1" | HOME=$2 PATH="$3:/usr/bin:/bin" sh -s -- --bogus 2>&1; echo "parent continues"' _ "$here/ok-console.sh" "$h" "$b")
check "piped run: bad argument stops, caller continues" sh -c 'case "$1" in *"unknown argument"*"parent continues"*) exit 0;; esac; exit 1' _ "$out"
rm -rf "$h"

setup; out=$(run --version 1.4.0); rc=$?; calls=$(cat "$h/stub/calls" 2>/dev/null)
check "--version 1.4.0 (failed publication) refused before kind and Helm" sh -c '[ "$1" -ne 0 ] && case "$2" in *"1.4.0 was not a completed release"*) case "$3" in *"kind create"*|*"helm "*) exit 1;; esac; exit 0;; esac; exit 1' _ "$rc" "$out" "$calls"
rm -rf "$h"

# Existing installations are detected and never changed (upgrades follow the release notes; from 1.3.0 the 1.4.0
# preflight stays mandatory).
rel() { printf '[{"name":"ok-console","namespace":"openkubes","revision":"1","updated":"2026-12-28 10:00:00","status":"%s","chart":"ok-console-%s","app_version":"%s"}]\n' "$2" "$1" "$1" > "$h/stub/release"; }
setup; touch "$h/stub/cluster-exists"; rel 1.3.0 deployed; out=$(run); rc=$?; calls=$(cat "$h/stub/calls")
check "existing 1.3.0 + default 1.5.0: STOP, no silent upgrade" sh -c '[ "$1" -ne 0 ] && case "$2" in *"Console 1.3.0 is already installed"*"never upgrades"*"upgrade instructions"*"console-v1.5.0"*"--version 1.3.0"*) exit 0;; esac; exit 1' _ "$rc" "$out"
check "existing installation: no helm install or upgrade" sh -c 'case "$1" in *"helm install"*|*"helm upgrade"*) exit 1;; esac; exit 0' _ "$calls"
check "release lookup uses the cluster's kubeconfig" has "$calls" "helm list --kubeconfig $h/.kube/ok-console -n openkubes --filter ^ok-console\$ -o json"
rm -rf "$h"

setup; touch "$h/stub/cluster-exists"; rel 1.4.1 deployed; out=$(run); rc=$?; calls=$(cat "$h/stub/calls")
check "existing 1.4.1 + default 1.5.0: STOP, points to the 1.5.0 upgrade instructions" sh -c '[ "$1" -ne 0 ] && case "$2" in *"Console 1.4.1 is already installed"*"never upgrades"*"To upgrade to 1.5.0"*"upgrade instructions"*"console-v1.5.0"*) exit 0;; esac; exit 1' _ "$rc" "$out"
check "existing 1.4.1: no helm install or upgrade" sh -c 'case "$1" in *"helm install"*|*"helm upgrade"*) exit 1;; esac; exit 0' _ "$calls"
rm -rf "$h"

setup; touch "$h/stub/cluster-exists"; rel 1.3.0 deployed; out=$(run --version 1.3.0); rc=$?; calls=$(cat "$h/stub/calls")
check "existing 1.3.0 + --version 1.3.0: nothing changed, summary shown" sh -c '[ "$1" -eq 0 ] && case "$2" in *"already installed; nothing changed"*"port-forward svc/ok-console-console"*) exit 0;; esac; exit 1' _ "$rc" "$out"
check "same version: no helm install or upgrade" sh -c 'case "$1" in *"helm install"*|*"helm upgrade"*) exit 1;; esac; exit 0' _ "$calls"
rm -rf "$h"

setup; touch "$h/stub/cluster-exists"; rel 1.4.1 failed; out=$(run); rc=$?
check "failed release: STOP, not repaired" sh -c '[ "$1" -ne 0 ] && case "$2" in *"is '"'"'failed'"'"', not deployed"*) exit 0;; esac; exit 1' _ "$rc" "$out"
rm -rf "$h"

setup; touch "$h/stub/cluster-exists"; out=$(run); calls=$(cat "$h/stub/calls")
check "existing cluster without a release: fresh install" has "$calls" "helm install ok-console oci://ghcr.io/openkubes/charts/ok-console --version 1.5.0"
rm -rf "$h"

echo "ok-console installer tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
