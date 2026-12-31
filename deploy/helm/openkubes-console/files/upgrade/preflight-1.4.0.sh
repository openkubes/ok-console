#!/usr/bin/env bash
# OpenKubes Console 1.4.0 upgrade preflight. Run it against the installed Console (1.3.0 or earlier) before
# `helm upgrade`, resolve its findings, then upgrade with --set upgrade.preflight=1.4.0. It only reads.
#
#   preflight-1.4.0.sh --namespace NAMESPACE [--release RELEASE] [--context CONTEXT] [--console-managed true|false]
#
# --console-managed: the nativeAccess.consoleManaged value you will upgrade with (default true).
# Needs, in the namespace: get and list on deployments, horizontalpodautoscalers and pods, and create on pods/exec.
# It is a snapshot: do not grant access or change subjects.json between the preflight and the upgrade.
# Exit codes: 0 pass, 3 review needed, 2 incompatible (the upgrade would fail or run two Console processes),
# 1 a check could not run.
set -uo pipefail

namespace='' release='ok-console' context='' managed_value='true'
usage() { echo "Usage: $0 --namespace NAMESPACE [--release RELEASE] [--context CONTEXT] [--console-managed true|false]" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --namespace|-n|--release|-r|--context|--console-managed) [ $# -ge 2 ] || usage ;;
  esac
  case "$1" in
    --namespace|-n) namespace="${2:-}"; shift 2 ;;
    --release|-r) release="${2:-}"; shift 2 ;;
    --context) context="${2:-}"; shift 2 ;;
    --console-managed) managed_value="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done
if [ -z "$namespace" ] || [ -z "$release" ] || { [ "$managed_value" != true ] && [ "$managed_value" != false ]; }; then usage; fi

here="$(cd "$(dirname "$0")" && pwd)"
k=(kubectl -n "$namespace")
[ -n "$context" ] && k=(kubectl --context "$context" -n "$namespace")
failed=0 incompatible=0 review=0

echo "OpenKubes Console 1.4.0 upgrade preflight: release $release in namespace $namespace"
selector="app.kubernetes.io/name=openkubes-console,app.kubernetes.io/instance=$release,app.kubernetes.io/component=console"
if ! deployments="$("${k[@]}" get deployment -l "$selector" -o jsonpath='{.items[*].metadata.name}')"; then
  echo "ERROR  Could not list Deployments in $namespace (see the kubectl message above)."
  exit 1
fi
deployment="${deployments%% *}"
if [ -z "$deployment" ]; then
  echo "ERROR  No Console Deployment of release $release found in namespace $namespace."
  exit 1
fi
field() { "${k[@]}" get deployment "$deployment" -o jsonpath="$1" 2>/dev/null; }
version="$(field '{.metadata.labels.app\.kubernetes\.io/version}')"
replicas="$(field '{.spec.replicas}')"
local_identity="$(field '{.spec.template.spec.containers[?(@.name=="console")].env[?(@.name=="OK_CONSOLE_LOCAL_IDENTITY_ENABLED")].value}')"
profile="$(field '{.spec.template.spec.containers[?(@.name=="console")].env[?(@.name=="OK_CONSOLE_PROFILE")].value}')"
echo "Installed: Console ${version:-unknown}, Deployment $deployment, ${replicas:-?} replica(s)."

# 1. One Console process. With Local identity (not profile ok-kubernetes-dev) and nativeAccess.consoleManaged true,
# 1.4.0 keeps Native Access bootstrap tokens in one process: one replica, Recreate, and nothing that scales it out.
if [ "$local_identity" = true ] && [ "$profile" != ok-kubernetes-dev ] && [ "$managed_value" = true ]; then
  if [ "${replicas:-1}" -gt 1 ]; then
    echo "BLOCK  $deployment runs $replicas replicas. Upgrade with replicaCount: 1, or keep several replicas with nativeAccess.consoleManaged: false (see the chart README, Several replicas)."
    incompatible=1
  fi
  if hpas="$("${k[@]}" get horizontalpodautoscalers -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.scaleTargetRef.kind}{" "}{.spec.scaleTargetRef.name}{"\n"}{end}')"; then
    while read -r name kind target; do
      if [ "$kind" = Deployment ] && [ "$target" = "$deployment" ]; then
        echo "BLOCK  HorizontalPodAutoscaler $name scales $deployment. Remove it, or upgrade with nativeAccess.consoleManaged: false."
        incompatible=1
      fi
    done <<< "$hpas"
  else
    echo "ERROR  Could not list HorizontalPodAutoscalers in $namespace: confirm that none scales $deployment."
    failed=1
  fi
  [ "$incompatible" = 0 ] && [ "$failed" = 0 ] && echo "PASS  One Console process: 1 replica, no autoscaler."
else
  echo "PASS  Console-managed Native Access is off for this upgrade: several replicas stay possible."
fi

# 2. Native Access granted before 1.4.0 to single sign-on users (inside the Console container, read-only).
"${k[@]}" exec -i "deployment/$deployment" -c console -- /nodejs/bin/node --input-type=module - < "$here/preflight-1.4.0.mjs"
case $? in
  0) ;;
  3) review=1 ;;
  *) echo "ERROR  The database check did not complete."; failed=1 ;;
esac

if [ "$failed" = 1 ]; then echo "RESULT Incomplete: resolve the errors above and run the preflight again."; exit 1; fi
if [ "$incompatible" = 1 ]; then echo "RESULT Incompatible: resolve the BLOCK findings, then run the preflight again."; exit 2; fi
if [ "$review" = 1 ]; then echo "RESULT Review needed: resolve or confirm each REVIEW finding, then upgrade with --set upgrade.preflight=1.4.0."; exit 3; fi
echo "RESULT Pass: upgrade with --set upgrade.preflight=1.4.0."
exit 0
