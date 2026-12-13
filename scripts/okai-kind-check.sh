#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
kubectl=$1 kubeconfig=$2 context=$3 creds=$4
namespace=openkubes-console
node24() { sh "$repo/scripts/okai-functional/node24.sh" "$@"; }
k() { "$kubectl" --kubeconfig "$kubeconfig" --context "$context" --request-timeout=12s "$@"; }
kn() { k -n "$namespace" "$@"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
uid=$(kn get deploy sample-ready -o jsonpath='{.metadata.uid}')
revision() {
  kn get deployment sample-ready -o json | jq -er --arg uid "$uid" 'select(.metadata.uid == $uid) | .metadata.resourceVersion'
}

authz() { k auth can-i "$1" "$2" -n "$namespace" --as="system:serviceaccount:$namespace:$3"; }
[[ $(authz list secrets okai-observer) = no ]] || fail 'Producer Secret denial could not be verified.'
[[ $(authz patch deployment/sample-ready okai-observer) = no ]] || fail 'Producer write denial could not be verified.'
[[ $(authz get deployment/sample-ready okai-observer) = yes ]] || fail 'Producer cannot read the selected Deployment.'
for resource in replicasets.apps pods events; do
  [[ $(authz list "$resource" okai-observer) = yes ]] || fail "Producer cannot read $resource in the scoped namespace."
  [[ $(k auth can-i list "$resource" -n default --as="system:serviceaccount:$namespace:okai-observer") = no ]] ||
    fail "Producer can read $resource outside the scoped namespace."
done
[[ $(k auth can-i get pods --subresource=log -n "$namespace" --as="system:serviceaccount:$namespace:okai-observer") = no ]] ||
  fail 'Producer can read Pod logs.'
[[ $(authz get deployment/ok-console ok-console) = no ]] || fail 'Console Kubernetes API denial could not be verified.'
[[ $(kn get deployment ok-console -o jsonpath='{.spec.template.spec.automountServiceAccountToken}') = false ]] || fail 'Console token mounting is enabled.'

for check in 'okai-observer 8443' 'okai-postgres 5432'; do
  read -r service port <<<"$check"
  ip=$(kn get service "$service" -o jsonpath='{.spec.clusterIP}')
  [[ "$ip" =~ ^[0-9.]+$ ]] || fail "No lab IPv4 Service address for $service."
  # Distinguish a measured drop from a failed kubectl exec. Only the exact timeout is accepted.
  probe=$(kn exec deploy/sample-ready -- nc -v -n -z -w 2 "$ip" "$port" 2>&1) || true
  grep -Fxq "nc: $ip ($ip:$port): Connection timed out" <<<"$probe" || fail "Could not prove fixture isolation from $service."
done
printf 'Workload policy blocked fixture access to the producer and PostgreSQL.\n'

forward_log=$(mktemp "${creds%/*}/observer-forward.XXXXXX")
changed=0
cleanup() {
  local failed=0
  if [[ "$changed" = 1 ]]; then
    revision >/dev/null && kn scale deployment/sample-ready --current-replicas=2 --replicas=1 || failed=1
  fi
  if [[ -n "${forward:-}" ]]; then kill "$forward" 2>/dev/null || true; wait "$forward" 2>/dev/null || true; fi
  rm "$forward_log"
  if [[ "$failed" = 1 ]]; then fail 'Could not restore the ready fixture to one replica.'; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
"$kubectl" --kubeconfig "$kubeconfig" --context "$context" -n "$namespace" port-forward \
  --address=127.0.0.1 --pod-running-timeout=10s service/okai-observer :8443 > "$forward_log" 2>&1 &
forward=$!
for ((i=0; i<20; i++)); do
  kill -0 "$forward" 2>/dev/null || fail 'Observer test forward failed.'
  observer_port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9][0-9]*\) -> 8443$/\1/p' "$forward_log")
  [[ -z "$observer_port" ]] || break
  sleep 1
done
[[ "$observer_port" =~ ^[0-9]+$ ]] || fail 'Observer test forward did not become ready.'
observe() {
  local host=okai-observer.openkubes-console.svc
  curl --noproxy '*' --cacert "$creds/ca.crt" --connect-to "$host:8443:127.0.0.1:$observer_port" \
    --silent --show-error --max-time 10 "$@" "https://$host:8443/api/console-observed-state/v0alpha2"
}
[[ $(observe -o /dev/null -w '%{http_code}') = 403 ]] || fail 'Producer did not reject a request without the BFF client certificate.'
observe --fail --cert "$creds/client.crt" --key "$creds/client.key" | jq -e \
  '.data | (has("workloadInventory") | not) and (.placements | any(.name == "openkubes-console/sample-ready"))' >/dev/null
observe --fail --cert "$creds/client.crt" --key "$creds/client.key" -H 'X-OpenKubes-Workload-Inventory: v1' | jq -e \
  '.data.workloadInventory | .schema == "openkubes.workload-inventory/v1" and .status == "observed" and
    (.deployments | length == 2 and all(
      .namespace == "openkubes-console" and (.pods | length >= 1) and
      (.replicaSets as $parents | all(.pods[]; . as $pod |
        any($parents[]; .name == $pod.replicaSet and .uid == $pod.replicaSetUid)))))' >/dev/null
printf 'Producer mTLS verified. Unauthenticated query returned 403.\n'

[[ $(kn get deployment sample-ready -o jsonpath='{.spec.replicas}') = 1 ]] || fail 'Expected the ready fixture at one replica.'
node24 "$repo/scripts/okai-kind-browser.mjs" "$creds" test 1 "$(revision)"
kn scale deployment/sample-ready --current-replicas=1 --replicas=2
changed=1
"$kubectl" --kubeconfig "$kubeconfig" --context "$context" -n "$namespace" rollout status deployment/sample-ready --timeout=45s
node24 "$repo/scripts/okai-kind-browser.mjs" "$creds" test 2 "$(revision)"
kn scale deployment/sample-ready --current-replicas=2 --replicas=1
changed=0
"$kubectl" --kubeconfig "$kubeconfig" --context "$context" -n "$namespace" rollout status deployment/sample-ready --timeout=45s
node24 "$repo/scripts/okai-kind-browser.mjs" "$creds" test 1 "$(revision)"
