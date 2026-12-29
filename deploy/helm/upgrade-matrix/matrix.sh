#!/usr/bin/env bash
# Console v1.2.7 historical upgrade matrix (Implementation Readiness Gate, section 4) on ONE disposable cluster.
# Each profile uses its own namespace and deletes it afterwards. Snapshots hold identities and digests only.
#
#   KUBECONFIG=<disposable cluster> OLD_CHART=<published ok-console-1.2.6.tgz> OUT=<0700 dir> \
#     deploy/helm/upgrade-matrix/matrix.sh <profile>...
#   profiles: p1a p1b p1h p1h-host p3 p234 negatives p5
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
  local ns=$1 file; file=$(mktemp -d)/deployer.kubeconfig  # a credential: never in the evidence directory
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
  # Helm 4 post-renderers are plugins: load the fixture from a private plugin directory (the user's plugins are untouched).
  local plugins; plugins=$(mktemp -d); cp -R "$here/g2-fixture" "$plugins/g2-fixture"
  HELM_PLUGINS=$plugins G2_NAMESPACE=$ns KUBECONFIG=$dk helm install "$REL" "$OLD_CHART" -n $ns "${vm[@]}" --wait --timeout "$TIMEOUT" \
    --post-renderer g2-fixture > "$OUT/$ns-install.log"
  rm -rf "$plugins"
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

served() { # serial of the certificate Traefik serves for host $2 (a throwaway client Pod in namespace $1)
  kubectl -n "$1" run "tls-probe-$RANDOM" --rm -i --restart=Never --quiet --image=alpine/openssl:3.3.2 --command -- \
    sh -c "openssl s_client -connect traefik.kube-system.svc:443 -servername $2 </dev/null 2>/dev/null | openssl x509 -noout -serial" \
    2>/dev/null | grep -o 'serial=.*'
}

cert_manager() { # cert-manager plus a private CA ClusterIssuer (disposable)
  helm upgrade --install cert-manager oci://quay.io/jetstack/charts/cert-manager --version v1.16.2 \
    -n cert-manager --create-namespace --set crds.enabled=true --wait --timeout 10m --registry-config "$(mktemp)" > "$OUT/p5-cert-manager.log"
  kubectl apply -f - > /dev/null <<'EOF'
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata: {name: matrix-selfsigned}
spec: {selfSigned: {}}
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: {name: matrix-private-ca, namespace: cert-manager}
spec: {isCA: true, commonName: matrix private CA, secretName: matrix-private-ca, privateKey: {algorithm: ECDSA, size: 256},
       issuerRef: {name: matrix-selfsigned, kind: ClusterIssuer}}
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata: {name: matrix-private-ca}
spec: {ca: {secretName: matrix-private-ca}}
EOF
  kubectl wait --for=condition=Ready clusterissuer/matrix-private-ca --timeout=120s > /dev/null
}

p5() { # external HTTPS isolation: private cert-manager issuer renewal and customer Secret replacement never touch the internal PKI
  local ns=p5 host=console.okc127.test
  local edge=("${INGRESS[@]}" --set ingress.host=$host --set ingress.tlsSecret=console-ingress
    --set-string 'ingress.annotations.cert-manager\.io/cluster-issuer=matrix-private-ca'
    --set-string 'service.annotations.traefik\.ingress\.kubernetes\.io/service\.serversscheme=https'
    --set 'networkPolicy.ingressFrom[0].namespaceSelector.matchLabels.kubernetes\.io/metadata\.name=kube-system')
  cert_manager
  old $ns "${edge[@]}"
  new $ns "${edge[@]}" > /dev/null
  kubectl -n $ns wait --for=condition=Ready certificate/console-ingress --timeout=180s > /dev/null
  snap $ns before; local first; first=$(served $ns $host); echo "served before: $first" | tee -a "$OUT/$ns.result"
  # 1. cert-manager renewal (manual trigger, as cmctl renew does), without any Console Helm operation.
  kubectl -n $ns patch certificate console-ingress --subresource=status --type=merge \
    -p '{"status":{"conditions":[{"type":"Issuing","status":"True","reason":"ManuallyTriggered","message":"upgrade matrix"}]}}' > /dev/null
  for _ in $(seq 1 60); do [ "$(kubectl -n $ns get certificate console-ingress -o jsonpath='{.status.revision}')" -ge 2 ] 2>/dev/null && break; sleep 2; done
  sleep 5; local renewed; renewed=$(served $ns $host); echo "served after renewal: $renewed" | tee -a "$OUT/$ns.result"
  [ -n "$first" ] && [ -n "$renewed" ] && [ "$first" != "$renewed" ] && echo "PASS renewal served a new certificate over a new connection" | tee -a "$OUT/$ns.result" \
    || echo "FAIL renewal not served" | tee -a "$OUT/$ns.result"
  snap $ns renewed
  expect $ns before renewed tls-bytes tls-annotations pki-checksums postgresql-not-restarted ready
  python3 - "$OUT/$ns-before.json" "$OUT/$ns-renewed.json" <<'EOF' | tee -a "$OUT/$ns.result"
import json, sys
a, b = (json.load(open(f)) for f in sys.argv[1:])
console = lambda s: {k: v['uid'] for k, v in s['pods'].items() if '-console-' in k and 'observer' not in k}
print(('PASS' if console(a) == console(b) else 'FAIL') + ' Console pod not restarted by the renewal')
print(('PASS' if a['revision'] == b['revision'] else 'FAIL') + ' no Helm operation during the renewal')
EOF
  # 2. Customer PKI: a kubernetes.io/tls Secret (no ca.crt), referenced without issuer annotations, then replaced in place.
  local keys; keys=$(mktemp -d)
  for n in 1 2; do
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=$host" \
      -addext "subjectAltName=DNS:$host" -keyout "$keys/$n.key" -out "$keys/$n.crt" 2>/dev/null
  done
  kubectl -n $ns create secret tls customer-tls --cert="$keys/1.crt" --key="$keys/1.key" > /dev/null
  new $ns "${INGRESS[@]}" --set ingress.host=$host --set ingress.tlsSecret=customer-tls \
    --set-string 'service.annotations.traefik\.ingress\.kubernetes\.io/service\.serversscheme=https' \
    --set 'networkPolicy.ingressFrom[0].namespaceSelector.matchLabels.kubernetes\.io/metadata\.name=kube-system' > /dev/null
  sleep 5; snap $ns customer; local c1; c1=$(served $ns $host)
  expect $ns renewed customer new-revision tls-bytes tls-annotations pki-checksums postgresql-not-restarted ready
  kubectl -n $ns create secret tls customer-tls --cert="$keys/2.crt" --key="$keys/2.key" --dry-run=client -o yaml | kubectl apply -f - > /dev/null
  rm -rf "$keys"
  sleep 10; local c2; c2=$(served $ns $host); snap $ns replaced
  [ -n "$c1" ] && [ -n "$c2" ] && [ "$c1" != "$c2" ] && echo "PASS customer Secret replaced in place is served without a Console upgrade" | tee -a "$OUT/$ns.result" \
    || echo "FAIL customer replacement not served ($c1 / $c2)" | tee -a "$OUT/$ns.result"
  expect $ns customer replaced tls-bytes tls-annotations pki-checksums postgresql-not-restarted ready
  cleanup $ns
  helm uninstall cert-manager -n cert-manager --wait > /dev/null 2>&1 || true
  kubectl delete clusterissuer matrix-selfsigned matrix-private-ca --ignore-not-found > /dev/null
  kubectl delete namespace cert-manager --wait=true > /dev/null 2>&1 || true
}

for profile in "$@"; do
  echo "== $profile"; "$profile"
done
grep -h '^FAIL' "$OUT"/*.result && exit 1 || echo "MATRIX PASS: $*"
