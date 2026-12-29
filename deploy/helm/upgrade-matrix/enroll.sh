#!/usr/bin/env bash
# Enrollment regression (R1) on the matrix cluster: the candidate Console with the pinned Producer chart archive, a second
# disposable k3s container as the registered cluster, Outbound registration through the real installer.
#   KUBECONFIG=<matrix cluster> OUT=<evidence dir> deploy/helm/upgrade-matrix/enroll.sh
# Creates and removes: namespace "enroll", the container okc127-target, a port-forward. Prints no secret.
set -euo pipefail
: "${KUBECONFIG:?matrix cluster kubeconfig}" "${OUT:?evidence dir}"
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
CHART=${CHART:-$root/deploy/helm/openkubes-console}
ns=enroll; target=okc127-target; port=18443
work=$(mktemp -d); chmod 700 "$work"
pf=
cleanup() {
  [ -n "$pf" ] && kill "$pf" 2>/dev/null || true
  helm uninstall ok -n "$ns" --wait --timeout 5m >/dev/null 2>&1 || true
  kubectl delete namespace "$ns" --wait=true --timeout=5m >/dev/null 2>&1 || true
  kubectl get clusterrole,clusterrolebinding -o name | grep -- "/$ns-" | xargs -r kubectl delete >/dev/null 2>&1 || true
  "$here/cluster.sh" down "$target" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

matrix_ip=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
url="https://$matrix_ip:30789/api/cluster-connection/v0alpha1/observations"
"$here/cluster.sh" up "$target" "$work/target.kubeconfig" 26544 > "$OUT/enroll-target.txt"
KUBECONFIG=$work/target.kubeconfig kubectl get namespace kube-system -o jsonpath='{.metadata.uid}' > "$OUT/enroll-target-uid.txt"

# Unattended first administrator (disposable credentials, never written to the evidence directory).
password=$(openssl rand -base64 24)
kubectl create namespace "$ns" >/dev/null
kubectl -n "$ns" create secret generic first-admin --from-literal=username=matrix-admin --from-literal=password="$password" >/dev/null
helm install ok "$CHART" -n "$ns" --wait --timeout 10m \
  --set identity.local.bootstrap.existingSecret=first-admin --set console.origin=https://localhost:$port \
  --set registration.enabled=true --set registration.outbound.url="$url" \
  --set registration.outbound.service.type=NodePort --set registration.outbound.service.nodePort=30789 > "$OUT/enroll-install.log"
kubectl -n "$ns" get configmap ok-console-enrollment -o jsonpath='{.data.enrollment\.json}' \
  | python3 -c 'import json,sys; c=json.load(sys.stdin)["chart"]; print(json.dumps({"archive": c["archive"], "sha256": c["sha256"]}))' \
  | tee "$OUT/enroll-pin.json"
kubectl -n "$ns" get secret ok-tls -o jsonpath='{.data.ca\.crt}' | base64 -d > "$work/ca.crt"
kubectl -n "$ns" port-forward svc/ok-console "$port:8787" > "$work/pf.log" 2>&1 &
pf=$!
for _ in $(seq 1 30); do curl -fsS --cacert "$work/ca.crt" -o /dev/null "https://localhost:$port/" 2>/dev/null && break; sleep 1; done

mkdir -p "$OUT/enroll"
BASE=https://localhost:$port USERNAME=matrix-admin PASSWORD=$password WORK=$work OUT=$OUT/enroll CA_BUNDLE=$work/ca.crt \
  TARGET_KUBECONFIG=$work/target.kubeconfig CLUSTER_NAME=okc127-target \
  node "$here/enrollment.mjs" | tee "$OUT/enroll.result"
KUBECONFIG=$work/target.kubeconfig helm list -A -o json \
  | python3 -c 'import json,sys; print(json.dumps([{k: r[k] for k in ("name","namespace","chart","status")} for r in json.load(sys.stdin)]))' \
  | tee "$OUT/enroll-target-helm.json"
grep -q '"chart": "openkubes-observed-state-producer-0.9.1"' "$OUT/enroll-target-helm.json" \
  && echo "PASS target runs the pinned Producer chart 0.9.1" | tee -a "$OUT/enroll.result" \
  || { echo "FAIL target does not run Producer chart 0.9.1" | tee -a "$OUT/enroll.result"; exit 1; }
grep -q '^SUMMARY .* passed' "$OUT/enroll.result" && ! grep -q '^FAIL' "$OUT/enroll.result"
