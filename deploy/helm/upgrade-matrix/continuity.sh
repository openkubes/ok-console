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
python3 - "$OUT" <<'EOF' | tee -a "$OUT/continuity.result"
import json, sys
out = sys.argv[1]
a, b = (json.load(open(f'{out}/target-{x}.json')) for x in ('before', 'after'))
same = lambda key: a[key] == b[key]
print(('PASS' if same('secrets') else 'FAIL') + ' enrollment trust on the target unchanged (Producer Secrets: UIDs and data digests)')
print(('PASS' if same('pods') else 'FAIL') + ' Producer pods not restarted or replaced')
print(('PASS' if same('rbac') else 'FAIL') + ' Producer RBAC unchanged (UIDs, resourceVersions)')
marks = json.load(open(f'{out}/marks.json'))
samples = [json.loads(line) for line in open(f'{out}/probe.jsonl')]
start, done = marks['upgrade-start'], marks['upgrade-done']
phase = lambda s: 'before' if s['t'] < start else 'during' if s['t'] < done else 'after'
current = lambda s: s['status'] == 200 and s['freshness'] == 'Current'
summary = {}
for name in ('before', 'during', 'after'):
    group = [s for s in samples if phase(s) == name]
    summary[name] = {'samples': len(group), 'current': sum(map(current, group)),
                     'unreachable': sum(s['status'] == 0 for s in group),
                     'other': sorted({f"{s['status']}/{s['freshness']}" for s in group if s['status'] != 0 and not current(s)})}
# Interruption: the span from the first non-Current sample to the next Current one.
gaps, open_at = [], None
for s in samples:
    if not current(s) and open_at is None: open_at = s['t']
    if current(s) and open_at is not None: gaps.append(round((s['t'] - open_at) / 1000, 1)); open_at = None
after = [s for s in samples if s['t'] >= done]
from datetime import datetime
ready = [json.loads(line) for line in open(f'{out}/console-ready.jsonl')]
app_up = lambda t: any('true' in r['ready'] and abs(r['t'] - t) <= 3000 for r in ready)
unreachable = [s for s in samples if s['status'] == 0]
summary['unreachableWhileConsoleReady'] = sum(app_up(s['t']) for s in unreachable)  # test transport (port-forward)
summary['unreachableWhileConsoleNotReady'] = len(unreachable) - summary['unreachableWhileConsoleReady']  # application
down = [r['t'] for r in ready if 'true' not in r['ready']]
summary['consoleNotReadySeconds'] = round((max(down) - min(down)) / 1000 + 2, 1) if down else 0
summary['portForwardStarts'] = len(open(f'{out}/port-forward-starts.txt').read().split())
ms = lambda iso: datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000 if iso else None
first_current = next((s for s in after if current(s)), None)
recovery = round((first_current['t'] - done) / 1000, 1) if first_current else None
newer = next((s for s in after if current(s) and (ms(s['observedAt']) or 0) > done), None)
before_rev = {s['revision'] for s in samples if phase(s) == 'before'}
summary.update({'upgradeSeconds': round((done - start) / 1000, 1), 'interruptionsSeconds': gaps, 'unrecovered': open_at is not None,
                'currentSecondsAfterUpgrade': recovery,
                'observationNewerThanUpgradeSecondsAfterUpgrade': round((newer['t'] - done) / 1000, 1) if newer else None,
                'revisionsBefore': len(before_rev), 'revisionsAfter': len({s['revision'] for s in after}),
                'newRevisionAfterUpgrade': bool({s['revision'] for s in after if current(s)} - before_rev)})
json.dump(summary, open(f'{out}/freshness-summary.json', 'w'), indent=1)
print(json.dumps(summary))
print(('PASS' if summary['before']['current'] == summary['before']['samples'] > 0 else 'FAIL') + ' Current throughout before the upgrade')
print(('PASS' if recovery is not None and recovery <= 120 else 'FAIL') + f' Current within 120 s after the upgrade ({recovery} s)')
print(('PASS' if newer and (newer['t'] - done) <= 120_000 else 'FAIL') + f" an observation newer than the upgrade is Current within 120 s ({summary['observationNewerThanUpgradeSecondsAfterUpgrade']} s)")
print(f"INFO observation revisions: {summary['revisionsBefore']} before, {summary['revisionsAfter']} after, new after upgrade: {summary['newRevisionAfterUpgrade']}")
print(('PASS' if not summary['unrecovered'] and all(current(s) for s in after[-6:]) else 'FAIL') + ' Current at the end (last 30 s)')
ids = {s['id'] for s in samples if s['id']}
print(('PASS' if len(ids) == 1 else 'FAIL') + f' cluster identity unchanged ({len(ids)} id)')
reachable = [s for s in samples if s['sessionStatus'] == 200]
print(('PASS' if reachable and all(s['sessionSame'] for s in reachable) else 'FAIL') + ' the pre-upgrade session kept its subject and permissions')
print(('PASS' if any(s['sessionStatus'] == 200 for s in after) else 'FAIL') + ' the pre-upgrade session still works after the upgrade')
end = json.load(open(f'{out}/probe-end.json'))
print(('PASS' if end['sameAuthorization'] and end['sameCluster'] else 'FAIL') + ' a fresh sign-in sees the same authorization and cluster')
EOF
! grep -q '^FAIL' "$OUT/continuity.result"
