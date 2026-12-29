#!/usr/bin/env bash
# Existing-Producer continuity through a native Helm upgrade (v1.2.7 qualification):
# published Console 1.2.6 with Outbound registration → a second disposable k3s cluster enrolled through the real installer
# with the Producer chart 1.2.6 pins (0.9.0), actively reporting → native `helm upgrade` to the candidate chart and image
# (no post-renderer, same values) → identity, enrollment trust, internal CA, authorization and connectivity preserved;
# observation freshness sampled every 5 s before, during and after the upgrade.
#   KUBECONFIG=<matrix cluster> OLD_CHART=<ok-console-1.2.6.tgz> IMAGE=<candidate repository:tag in the cluster> \
#     OUT=<evidence dir> deploy/helm/upgrade-matrix/continuity.sh
# Creates and removes: namespace "cont", the container okc127-target, a port-forward loop, a probe. Prints no secret.
set -euo pipefail
: "${KUBECONFIG:?matrix cluster kubeconfig}" "${OLD_CHART:?1.2.6 chart}" "${IMAGE:?candidate image}" "${OUT:?evidence dir}"
here=$(cd "$(dirname "$0")" && pwd)
CHART=${CHART:-$(cd "$here/.." && pwd)/openkubes-console}
REL=ok; ns=cont; target=okc127-target; port=18443; producer=openkubes-observer
work=$(mktemp -d); chmod 700 "$work"
pfloop=; probe=; readyloop=
result() { echo "$1" | tee -a "$OUT/continuity.result"; }
cleanup() {
  [ -n "$probe" ] && kill "$probe" 2>/dev/null || true
  [ -n "$readyloop" ] && kill "$readyloop" 2>/dev/null || true
  [ -n "$pfloop" ] && { pkill -P "$pfloop" 2>/dev/null; kill "$pfloop" 2>/dev/null; } || true
  helm uninstall "$REL" -n "$ns" --wait --timeout 5m >/dev/null 2>&1 || true
  kubectl delete namespace "$ns" --wait=true --timeout=5m >/dev/null 2>&1 || true
  kubectl get clusterrole,clusterrolebinding -o name | grep -- "/$ns-" | xargs -r kubectl delete >/dev/null 2>&1 || true
  "$here/cluster.sh" down "$target" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mark() { python3 -c 'import json,sys,time; p=sys.argv[1]; d=json.load(open(p)) if __import__("os").path.exists(p) else {}; d[sys.argv[2]]=int(time.time()*1000); json.dump(d,open(p,"w"))' "$OUT/marks.json" "$1"; }

matrix_ip=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
url="https://$matrix_ip:30789/api/cluster-connection/v0alpha1/observations"
"$here/cluster.sh" up "$target" "$work/target.kubeconfig" 26544 > "$OUT/target.txt"
tk() { KUBECONFIG=$work/target.kubeconfig "$@"; }
tk kubectl get namespace kube-system -o jsonpath='{.metadata.uid}' > "$OUT/target-uid.txt"

password=$(openssl rand -base64 24)
kubectl create namespace "$ns" >/dev/null
kubectl -n "$ns" create secret generic first-admin --from-literal=username=matrix-admin --from-literal=password="$password" >/dev/null
values=(--set identity.local.bootstrap.existingSecret=first-admin --set console.origin=https://localhost:$port
  --set registration.enabled=true --set registration.outbound.url="$url"
  --set registration.outbound.service.type=NodePort --set registration.outbound.service.nodePort=30789)
helm install "$REL" "$OLD_CHART" -n "$ns" --wait --timeout 10m "${values[@]}" > "$OUT/install-1.2.6.log"
kubectl -n "$ns" get configmap "$REL-console-enrollment" -o jsonpath='{.data.enrollment\.json}' \
  | python3 -c 'import json,sys; c=json.load(sys.stdin)["chart"]; print(json.dumps({"archive": c["archive"], "sha256": c["sha256"]}))' > "$OUT/pin-1.2.6.json"
kubectl -n "$ns" get secret "$REL-tls" -o jsonpath='{.data.ca\.crt}' | base64 -d > "$work/ca.crt"
# The test transport: a port-forward that reconnects after the pod replacement (its exit is expected, never fatal).
( set +e; while :; do date +%s000 >> "$OUT/port-forward-starts.txt"
    kubectl -n "$ns" port-forward "svc/$REL-console" "$port:8787" >> "$work/pf.log" 2>&1; sleep 1; done ) &
pfloop=$!
for _ in $(seq 1 30); do curl -fsS --cacert "$work/ca.crt" -o /dev/null "https://localhost:$port/" 2>/dev/null && break; sleep 1; done

mkdir -p "$OUT/enroll"
BASE=https://localhost:$port USERNAME=matrix-admin PASSWORD=$password WORK=$work OUT=$OUT/enroll CA_BUNDLE=$work/ca.crt \
  TARGET_KUBECONFIG=$work/target.kubeconfig CLUSTER_NAME=$target node "$here/enrollment.mjs" > "$OUT/enroll.result"
grep -q '^FAIL\|^ERROR' "$OUT/enroll.result" && { result "FAIL enrollment on 1.2.6 (see enroll.result)"; exit 1; }
result "PASS enrolled $target through the 1.2.6 installer ($(tail -1 "$OUT/enroll.result"))"
tk helm -n "$producer" history "$producer" -o json | python3 -c 'import json,sys; h=json.load(sys.stdin)[-1]; print(h["chart"], h["revision"])' > "$OUT/target-producer-before.txt"
grep -q '^openkubes-observed-state-producer-0.9.0 ' "$OUT/target-producer-before.txt" \
  && result "PASS target runs Producer chart 0.9.0 ($(cat "$OUT/target-producer-before.txt"))" \
  || { result "FAIL target Producer is $(cat "$OUT/target-producer-before.txt")"; exit 1; }

python3 "$here/snapshot.py" take "$ns" "$REL" "$OUT/console-before.json"
tk python3 "$here/snapshot.py" take "$producer" "$producer" "$OUT/target-before.json"
BASE=https://localhost:$port USERNAME=matrix-admin PASSWORD=$password OUT=$OUT CLUSTER_NAME=$target STOP_FILE=$work/stop \
  node "$here/continuity.mjs" > "$OUT/probe.log" 2>&1 &
probe=$!
# Application availability, independent of the test transport: Console pod readiness every 2 s.
( set +e; while :; do printf '{"t": %s, "ready": "%s"}\n' "$(date +%s000)" \
    "$(kubectl -n "$ns" get pods -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component=console" \
       -o jsonpath='{range .items[*]}{.status.containerStatuses[0].ready}{" "}{end}' 2>/dev/null)" >> "$OUT/console-ready.jsonl"; sleep 2; done ) &
readyloop=$!
mark probe-start; sleep 90                                  # freshness before the upgrade

# Internal TLS preflight (gate 9.3) with the candidate names, then the native upgrade: same values, candidate image.
img=(--set "image.repository=${IMAGE%:*}" --set "image.tag=${IMAGE##*:}" --set image.pullPolicy=Never)
names=$(helm template "$REL" "$CHART" -n "$ns" "${values[@]}" "${img[@]}" --show-only templates/deployment.yaml \
  | sed -n "s/.*OK_CONSOLE_INTERNAL_TLS_NAMES, value: '\(.*\)' }$/\1/p")
[ -n "$names" ] && kubectl -n "$ns" exec -i "deploy/$REL-console" -c console -- /nodejs/bin/node --input-type=module - \
  --expect-names "$names" < "$here/../../../bff/internalTls.mjs" > "$OUT/preflight.txt" \
  && result "PASS preflight: the running material covers the candidate names $names" \
  || { result "FAIL preflight"; exit 1; }
mark upgrade-start
helm upgrade "$REL" "$CHART" -n "$ns" --wait --timeout 10m "${values[@]}" "${img[@]}" > "$OUT/upgrade.log"
mark upgrade-done
sleep 180                                                   # freshness after the upgrade
touch "$work/stop"; wait "$probe"; probe=; kill "$readyloop" 2>/dev/null; readyloop=
mark probe-end

tk kubectl -n "$producer" logs "deploy/$producer" --since=10m --tail=400 > "$work/producer.log" 2>&1 || true
grep -v -i -E 'BEGIN|PRIVATE|token|password|secret' "$work/producer.log" | tail -60 > "$OUT/producer-log-tail.txt" || true
python3 "$here/snapshot.py" take "$ns" "$REL" "$OUT/console-after.json"
tk python3 "$here/snapshot.py" take "$producer" "$producer" "$OUT/target-after.json"
python3 "$here/snapshot.py" expect "$OUT/console-before.json" "$OUT/console-after.json" \
  new-revision tls-bytes tls-names-recorded other-secrets pki-checksums postgresql-not-restarted rbac-uids pvcs ready | tee -a "$OUT/continuity.result"
running=$(kubectl -n "$ns" get pods -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component=console" -o jsonpath='{.items[0].spec.containers[0].image}')
[ "$running" = "$IMAGE" ] && result "PASS the Console runs the candidate image $IMAGE (startup TLS validation passed)" || result "FAIL Console image $running"
tk helm -n "$producer" history "$producer" -o json | python3 -c 'import json,sys; h=json.load(sys.stdin)[-1]; print(h["chart"], h["revision"])' > "$OUT/target-producer-after.txt"
cmp -s "$OUT/target-producer-before.txt" "$OUT/target-producer-after.txt" \
  && result "PASS target Producer release unchanged ($(cat "$OUT/target-producer-after.txt"))" || result "FAIL target Producer release changed"
python3 "$here/continuity-analyze.py" "$OUT" | tee -a "$OUT/continuity.result"
! grep -q '^FAIL' "$OUT/continuity.result"
