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

if k auth can-i list secrets -n "$namespace" --as="system:serviceaccount:$namespace:okai-observer" --quiet; then fail 'Producer can read Secrets.'; fi
if k auth can-i patch deployment/sample-ready -n "$namespace" --as="system:serviceaccount:$namespace:okai-observer" --quiet; then fail 'Producer can modify a deployment.'; fi
k auth can-i get deployment/sample-ready -n "$namespace" --as="system:serviceaccount:$namespace:okai-observer" --quiet
if k auth can-i get deployment/ok-console -n "$namespace" --as="system:serviceaccount:$namespace:ok-console" --quiet; then fail 'Console has an unexpected Kubernetes API permission.'; fi
[[ $(kn get deployment ok-console -o jsonpath='{.spec.template.spec.automountServiceAccountToken}') = false ]] || fail 'Console token mounting is enabled.'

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
  '.data.placements | any(.name == "openkubes-console/sample-ready")' >/dev/null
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
