#!/usr/bin/env bash
# Console v1.2.7 historical upgrade matrix (Implementation Readiness Gate, section 4) on ONE disposable cluster.
# Each profile uses its own namespace and deletes it afterwards. Snapshots hold identities and digests only.
#
#   KUBECONFIG=<disposable cluster> OLD_CHART=<published ok-console-1.2.6.tgz> OUT=<0700 dir> \
#     deploy/helm/upgrade-matrix/matrix.sh <profile>...
#   profiles: p1a p1b p1h p1h-host p3 p234 negatives
#
# Never point KUBECONFIG at a shared or production cluster: the script creates and deletes namespaces, cluster RBAC
# for its namespaces and a scoped deployer ServiceAccount.
set -euo pipefail
: "${KUBECONFIG:?disposable cluster kubeconfig}" "${OLD_CHART:?published 1.2.6 chart archive}" "${OUT:?evidence dir}"
here=$(cd "$(dirname "$0")" && pwd)
CHART=${CHART:-$(cd "$here/.." && pwd)/openkubes-console}
REL=ok
TIMEOUT=${TIMEOUT:-10m}
snap() { python3 "$here/snapshot.py" take "$1" "$REL" "$OUT/$1-$2.json"; }
expect() { local ns=$1 a=$2 b=$3; shift 3; python3 "$here/snapshot.py" expect "$OUT/$ns-$a.json" "$OUT/$ns-$b.json" "$@" | tee -a "$OUT/$ns.result"; }
old() { local ns=$1; shift; helm install "$REL" "$OLD_CHART" -n "$ns" --create-namespace --wait --timeout "$TIMEOUT" "$@" > "$OUT/$ns-install.log"; }
new() { local ns=$1; shift; helm upgrade "$REL" "$CHART" -n "$ns" --wait --timeout "$TIMEOUT" "$@"; }
refused() { # an upgrade that must stop before changing anything
  local ns=$1 pattern=$2; shift 2
  if new "$ns" "$@" > "$OUT/$ns-refused.log" 2>&1; then echo "FAIL upgrade was expected to stop ($pattern)" | tee -a "$OUT/$ns.result"; return 1; fi
  if grep -q "$pattern" "$OUT/$ns-refused.log"; then echo "PASS upgrade stopped: $pattern" | tee -a "$OUT/$ns.result"
  else echo "FAIL upgrade stopped for another reason" | tee -a "$OUT/$ns.result"; return 1; fi
}
preflight() { # gate 9.3: the names come from the candidate render with the same values; the check runs in the running pod
  local ns=$1; shift
  local names; names=$(helm template "$REL" "$CHART" -n "$ns" "$@" --show-only templates/deployment.yaml \
    | sed -n "s/.*OK_CONSOLE_INTERNAL_TLS_NAMES, value: '\(.*\)' }$/\1/p")
  echo "expected names: $names" > "$OUT/$ns-preflight.txt"
  kubectl -n "$ns" exec -i "deploy/$REL-console" -c console -- /nodejs/bin/node --input-type=module - --expect-names "$names" \
    < "$here/../../../bff/internalTls.mjs" | tee -a "$OUT/$ns-preflight.txt"
}
cleanup() { helm uninstall "$REL" -n "$1" --wait --timeout 5m >/dev/null 2>&1 || true
  kubectl delete namespace "$1" --wait=true --timeout=5m >/dev/null 2>&1 || true
  kubectl delete clusterrole,clusterrolebinding -l "app.kubernetes.io/instance=$REL" --ignore-not-found >/dev/null
  kubectl get clusterrole,clusterrolebinding -o name | grep -- "/$1-" | xargs -r kubectl delete >/dev/null 2>&1 || true; }
INGRESS=(--set ingress.enabled=true --set ingress.className=traefik)

p1a() { # default 1.2.6 → candidate, defaults; then a repeated upgrade
  local ns=p1a; old $ns; snap $ns before
  preflight $ns
  new $ns >/dev/null; snap $ns after
  expect $ns before after new-revision tls-bytes tls-names-recorded other-secrets pki-checksums postgresql-not-restarted rbac-uids pvcs ready
  new $ns >/dev/null; snap $ns again
  expect $ns after again new-revision tls-bytes tls-annotations other-secrets pki-checksums postgresql-not-restarted rbac-uids ready
  cleanup $ns
}

p1b() { # fresh standalone candidate, no cert-manager
  local ns=p1b
  helm install "$REL" "$CHART" -n $ns --create-namespace --wait --timeout "$TIMEOUT" > "$OUT/$ns-install.log"; snap $ns after
  python3 - "$OUT/$ns-after.json" <<'EOF' | tee -a "$OUT/$ns.result"
import json, sys
s = json.load(open(sys.argv[1]))
tls = s['secrets']['ok-tls']
print(('PASS' if 'openkubes.io/pki-names' in tls['annotations'] else 'FAIL') + ' generated internal PKI records its names')
print(('PASS' if all(w['ready'] >= 1 for w in s['workloads'].values()) else 'FAIL') + ' all workloads ready')
EOF
  preflight $ns
  cleanup $ns
}

p1h() { # 1.2.6 with Ingress (legacy: the Ingress host is in the internal hash) → candidate same host → new host
  local ns=p1h; old $ns "${INGRESS[@]}" --set ingress.host=a.okc127.test; snap $ns before
  new $ns "${INGRESS[@]}" --set ingress.host=a.okc127.test >/dev/null; snap $ns after
  expect $ns before after new-revision tls-bytes tls-names-recorded pki-checksums postgresql-not-restarted ready
  new $ns "${INGRESS[@]}" --set ingress.host=b.okc127.test --set console.origin=https://b.okc127.test >/dev/null; snap $ns host
  expect $ns after host new-revision tls-bytes tls-annotations pki-checksums postgresql-not-restarted ready
  cleanup $ns
}

p1h-host() { # host change in the same upgrade as the format change: unprovable → stop; retain after preflight
  local ns=p1h-host; old $ns "${INGRESS[@]}" --set ingress.host=a.okc127.test; snap $ns before
  refused $ns "issued for other internal names" "${INGRESS[@]}" --set ingress.host=b.okc127.test --set console.origin=https://b.okc127.test
  snap $ns refused; expect $ns before refused same-revision
  preflight $ns "${INGRESS[@]}" --set ingress.host=b.okc127.test --set console.origin=https://b.okc127.test
  new $ns "${INGRESS[@]}" --set ingress.host=b.okc127.test --set console.origin=https://b.okc127.test --set tls.retainExisting=true >/dev/null
  snap $ns retained
  expect $ns before retained new-revision tls-bytes tls-annotations other-secrets pki-checksums postgresql-not-restarted ready
  cleanup $ns
}

p3() { # stale legacy annotation (the ok-infra shape) with Outbound registration enabled → retain
  local ns=p3 url=https://receiver.okc127.test:30789/api/cluster-connection/v0alpha1/observations
  local reg=(--set registration.enabled=true --set registration.outbound.url=$url --set registration.outbound.service.type=NodePort --set registration.outbound.service.nodePort=30789)
  old $ns "${reg[@]}"
  kubectl -n $ns annotate secret "$REL-tls" openkubes.io/pki-inputs="$(printf stale | shasum -a 256 | cut -d' ' -f1)" --overwrite >/dev/null
  snap $ns before
  preflight $ns "${reg[@]}"
  refused $ns "issued for other internal names" "${reg[@]}"
  snap $ns refused; expect $ns before refused same-revision
  new $ns "${reg[@]}" --set tls.retainExisting=true >/dev/null; snap $ns after
  expect $ns before after new-revision tls-bytes tls-annotations other-secrets pki-checksums postgresql-not-restarted rbac-uids pvcs ready
  cleanup $ns
}

deployer() { # namespace-scoped Helm deployer (namespace admin only), as on ok-infra
  local ns=$1 file="$OUT/$1-deployer.kubeconfig"
  kubectl create namespace "$ns" >/dev/null
  kubectl -n "$ns" create serviceaccount deployer >/dev/null
  kubectl -n "$ns" create rolebinding deployer-admin --clusterrole=admin --serviceaccount="$ns:deployer" >/dev/null
  local server token ca
  server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
  ca=$(kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
  token=$(kubectl -n "$ns" create token deployer --duration=2h)
  umask 077
  cat > "$file" <<EOF
apiVersion: v1
kind: Config
clusters: [{name: c, cluster: {server: "$server", certificate-authority-data: "$ca"}}]
users: [{name: deployer, user: {token: "$token"}}]
contexts: [{name: d, context: {cluster: c, user: deployer, namespace: "$ns"}}]
current-context: d
EOF
  echo "$file"
}

p234() { # owner RBAC (incl. VM namespaces) + scoped deployer with a g2-style post-renderer + stale TLS → standard upgrade
  local ns=p234 vm=(--set 'observer.vmInventory.namespaces={vm-a,vm-b}')
  kubectl create namespace vm-a >/dev/null; kubectl create namespace vm-b >/dev/null
  local dk; dk=$(deployer $ns)
  # The owner provisions the observer grants with their own credentials (rendered from the same values).
  helm template "$REL" "$CHART" -n $ns "${vm[@]}" --set observer.rbac.create=false --set observer.rbac.ownerManifest=true \
    --show-only charts/observer/templates/rbac.yaml | kubectl apply -f - > "$OUT/$ns-owner-rbac.log"
  # 1.2.6 cannot omit them, so the scoped deployer installs it through a g2-style post-renderer (fixture only).
  G2_NAMESPACE=$ns KUBECONFIG=$dk helm install "$REL" "$OLD_CHART" -n $ns "${vm[@]}" --wait --timeout "$TIMEOUT" \
    --post-renderer "$here/g2-fixture.py" > "$OUT/$ns-install.log"
  kubectl -n $ns annotate secret "$REL-tls" openkubes.io/pki-inputs="$(printf stale | shasum -a 256 | cut -d' ' -f1)" --overwrite >/dev/null
  snap $ns before
  # Historical RBAC preflight: a server dry run as the deployer, and the prune check against the current release.
  KUBECONFIG=$dk helm upgrade "$REL" "$CHART" -n $ns "${vm[@]}" --set observer.rbac.create=false --set tls.retainExisting=true \
    --dry-run=server -o json > "$OUT/$ns-dry-run.json"
  KUBECONFIG=$dk python3 "$here/snapshot.py" prune-check $ns "$REL" "$OUT/$ns-dry-run.json" | tee -a "$OUT/$ns.result"
  python3 - "$OUT/$ns-dry-run.json" $ns <<'EOF' | tee -a "$OUT/$ns.result"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(json.load(open(sys.argv[1]))['manifest']) if d]
foreign = [(d['kind'], d['metadata']['name']) for d in docs if d['kind'].startswith('Cluster') or d['metadata'].get('namespace') not in (None, sys.argv[2])]
print(('PASS' if not foreign else 'FAIL') + f' candidate release has no cluster-scoped or foreign object {foreign}')
EOF
  KUBECONFIG=$dk helm upgrade "$REL" "$CHART" -n $ns "${vm[@]}" --set observer.rbac.create=false --set tls.retainExisting=true \
    --wait --timeout "$TIMEOUT" > "$OUT/$ns-upgrade.log"; snap $ns after
  expect $ns before after new-revision tls-bytes tls-annotations other-secrets pki-checksums postgresql-not-restarted rbac-untouched pvcs ready
  cleanup $ns; kubectl delete namespace vm-a vm-b --wait=true >/dev/null
  kubectl get clusterrole,clusterrolebinding -o name | grep -- "/$ns-" | xargs -r kubectl delete >/dev/null 2>&1 || true
}

negatives() { # never mint on upgrade; never re-issue the observer trust implicitly
  local ns=neg
  helm install "$REL" "$CHART" -n $ns --create-namespace --wait --timeout "$TIMEOUT" > "$OUT/$ns-install.log"
  # Disposable test keys, kept outside the evidence directory and removed right after the restore.
  local keep; keep=$(mktemp -d); chmod 700 "$keep"
  kubectl -n $ns get secret "$REL-tls" -o json | python3 -c 'import json,sys; d=json.load(sys.stdin); [d["metadata"].pop(k,None) for k in ("uid","resourceVersion","creationTimestamp","managedFields")]; json.dump(d,open(sys.argv[1],"w"))' "$keep/tls.json"
  kubectl -n $ns delete secret "$REL-tls" >/dev/null
  refused $ns "missing or unreadable on upgrade"
  kubectl apply -f "$keep/tls.json" >/dev/null && rm "$keep/tls.json" && rmdir "$keep"
  kubectl -n $ns delete secret "$REL-observer-client" >/dev/null
  refused $ns "observer trust pair"
  cleanup $ns
}

for profile in "$@"; do
  echo "== $profile"; "$profile"
done
grep -h '^FAIL' "$OUT"/*.result && exit 1 || echo "MATRIX PASS: $*"
