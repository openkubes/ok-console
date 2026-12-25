#!/usr/bin/env bash
# Live acceptance of the final access model (ADR-046 amendment) with downloaded native kubeconfigs and plain kubectl.
# Prints PASS/FAIL per check, cleans up everything it creates (trap), and exits non-zero if any check failed.
#
#   EDITOR_KUBECONFIG=…  Editor assignment in $NS             (required)
#   VIEWER_KUBECONFIG=…  Viewer assignment in $VIEWER_NS      (required; another user, or the same namespace)
#   NS=demo              namespace assigned to the Editor (Pod Security restricted)
#   VIEWER_NS=$NS        namespace assigned to the Viewer
#   SUPERADMIN_KUBECONFIG=…   optional: a Super Admin's native kubeconfig
#   SUPERADMIN_EXPECT=admin|none   admin: the owner switch is on (OKDEV_SUPERADMIN_CLUSTER_ADMIN=true);
#                                  none:  it is off (the kubeconfig, if given, must not administer kube-system)
#   OWNER_KUBECONFIG=…   optional: the cluster owner's admin kubeconfig (creates one non-usable ServiceAccount for the
#                        negative check, verifies the switch's ClusterRoleBinding and, impersonating the Console
#                        issuer, checks the issuer guards of OK-269 A); never used for Developer checks
#   IMAGE=…              unprivileged image (default: the okdev demo image, already present on okdev clusters)
#
# Example (okdev / QA): EDITOR_KUBECONFIG=~/Downloads/editor.kubeconfig VIEWER_KUBECONFIG=~/Downloads/viewer.kubeconfig \
#   SUPERADMIN_KUBECONFIG=~/Downloads/root.kubeconfig SUPERADMIN_EXPECT=admin scripts/dev/access-acceptance.sh
set -uo pipefail

: "${EDITOR_KUBECONFIG:?set EDITOR_KUBECONFIG to the downloaded Editor kubeconfig}"
: "${VIEWER_KUBECONFIG:?set VIEWER_KUBECONFIG to the downloaded Viewer kubeconfig}"
NS=${NS:-demo}
VIEWER_NS=${VIEWER_NS:-$NS}
SUPERADMIN_EXPECT=${SUPERADMIN_EXPECT:-}
IMAGE=${IMAGE:-nginxinc/nginx-unprivileged@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0}
RUN=acc-$(date +%s)-$$
PASSED=0
FAILED=0
OUT=$(mktemp -d)

k() { local config=$1; shift; env -u KUBECONFIG kubectl --kubeconfig "$config" --request-timeout=20s "$@"; }
editor() { k "$EDITOR_KUBECONFIG" -n "$NS" "$@"; }
viewer() { k "$VIEWER_KUBECONFIG" -n "$VIEWER_NS" "$@"; }
owner() { k "$OWNER_KUBECONFIG" "$@"; }
pass() { PASSED=$((PASSED + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAILED=$((FAILED + 1)); printf 'FAIL  %s\n' "$1"; [ -s "$OUT/last" ] && sed 's/^/      /' "$OUT/last" | head -5; }
# expect_ok NAME CMD… / expect_refused NAME [PATTERN] -- CMD…  (PATTERN: an extended regex the refusal must match)
expect_ok() { local name=$1; shift; if "$@" >"$OUT/last" 2>&1; then pass "$name"; else fail "$name"; fi; }
expect_refused() {
  local name=$1 pattern=$2; shift 2; [ "$1" = -- ] && shift
  if "$@" >"$OUT/last" 2>&1; then fail "$name (was allowed)"
  elif [ -n "$pattern" ] && ! grep -Eqi "$pattern" "$OUT/last"; then fail "$name (refused for another reason)"
  else pass "$name"; fi
}

cleanup() {
  editor delete deployment "$RUN-web" "$RUN-plain" --ignore-not-found --wait=false >/dev/null 2>&1
  editor delete configmap "$RUN-cm" --ignore-not-found >/dev/null 2>&1
  editor delete service "$RUN-svc" "$RUN-ext" --ignore-not-found >/dev/null 2>&1
  editor delete pod "$RUN-pod" "$RUN-priv" "$RUN-host" "$RUN-sa" "$RUN-aud" --ignore-not-found --wait=false >/dev/null 2>&1
  if [ -n "${SUPERADMIN_KUBECONFIG:-}" ]; then k "$SUPERADMIN_KUBECONFIG" -n kube-system delete configmap "$RUN-admin" --ignore-not-found >/dev/null 2>&1; fi
  if [ -n "${OWNER_KUBECONFIG:-}" ]; then
    owner -n openkubes-access delete secret -l "acceptance-run=$RUN" --ignore-not-found >/dev/null 2>&1
    owner -n "$NS" delete serviceaccount "$RUN-other" --ignore-not-found >/dev/null 2>&1
    owner -n "$NS" delete deployment,configmap,service,pod -l "acceptance-run=$RUN" --ignore-not-found --wait=false >/dev/null 2>&1
    owner -n kube-system delete configmap "$RUN-admin" --ignore-not-found >/dev/null 2>&1
  fi
  rm -rf "$OUT"
}
trap cleanup EXIT

restricted_spec() { # $1 = extra pod spec lines (indented 6), $2 = extra container securityContext lines
  cat <<YAML
      securityContext: {runAsNonRoot: true, seccompProfile: {type: RuntimeDefault}}
$1
      containers:
      - name: web
        image: $IMAGE
        ports: [{containerPort: 8080}]
        resources: {requests: {cpu: 5m, memory: 16Mi}, limits: {cpu: 100m, memory: 64Mi}}
        securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}$2}
YAML
}
deployment() {
  cat <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: {name: $RUN-web, labels: {acceptance-run: $RUN}}
spec:
  replicas: 1
  selector: {matchLabels: {app: $RUN-web}}
  template:
    metadata: {labels: {app: $RUN-web, acceptance-run: $RUN}}
    spec:
$(restricted_spec "" "")
YAML
}
pod() { # $1 = name, $2 = extra pod spec, $3 = extra container securityContext
  cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $1, labels: {acceptance-run: $RUN}}
spec:
$(restricted_spec "$2" "$3" | sed 's/^  //')
YAML
}

echo "== Editor in $NS"
deployment | editor apply -f - >"$OUT/last" 2>&1 && pass "Editor: kubectl apply Deployment (restricted-compliant)" || fail "Editor: kubectl apply Deployment (restricted-compliant)"
editor rollout status "deployment/$RUN-web" --timeout=120s >"$OUT/last" 2>&1 && pass "Editor: Deployment becomes ready" || fail "Editor: Deployment becomes ready"
expect_ok "Editor: kubectl create deployment (plain)" editor create deployment "$RUN-plain" --image="$IMAGE"
expect_ok "Editor: patch Deployment" editor patch deployment "$RUN-web" --type=merge -p '{"metadata":{"labels":{"patched":"yes"}}}'
expect_ok "Editor: edit Deployment (kubectl label)" editor label deployment "$RUN-web" edited=yes --overwrite
expect_ok "Editor: scale Deployment" editor scale deployment "$RUN-web" --replicas=2
expect_ok "Editor: rollout restart Deployment" editor rollout restart deployment "$RUN-web"
expect_ok "Editor: list pods" editor get pods
pod "$RUN-pod" "" "" | editor apply -f - >"$OUT/last" 2>&1 && pass "Editor: create a bare Pod (restricted-compliant)" || fail "Editor: create a bare Pod (restricted-compliant)"
expect_ok "Editor: label (edit) own Pod" editor label pod "$RUN-pod" edited=yes --overwrite
expect_ok "Editor: delete Pod" editor delete pod "$RUN-pod" --wait=false
expect_ok "Editor: create ConfigMap" editor create configmap "$RUN-cm" --from-literal=a=1
expect_ok "Editor: edit ConfigMap" editor patch configmap "$RUN-cm" --type=merge -p '{"data":{"a":"2"}}'
expect_ok "Editor: create Service" editor create service clusterip "$RUN-svc" --tcp=80:8080

echo "== Viewer in $VIEWER_NS (read-only)"
expect_ok "Viewer: list pods" viewer get pods
expect_ok "Viewer: list deployments" viewer get deployments
expect_refused "Viewer: create Deployment refused" "forbidden" -- viewer create deployment "$RUN-viewer" --image="$IMAGE"
expect_refused "Viewer: create ConfigMap refused" "forbidden" -- viewer create configmap "$RUN-viewer" --from-literal=a=1
expect_refused "Viewer: create Service refused" "forbidden" -- viewer create service clusterip "$RUN-viewer" --tcp=80:8080
if [ "$VIEWER_NS" = "$NS" ]; then
  expect_refused "Viewer: patch Deployment refused" "forbidden" -- viewer patch deployment "$RUN-web" --type=merge -p '{"metadata":{"labels":{"v":"x"}}}'
  expect_refused "Viewer: scale Deployment refused" "forbidden" -- viewer scale deployment "$RUN-web" --replicas=3
  sleep 2  # kubectl refuses a second restart within one second client-side; give the Viewer a clean attempt
  expect_refused "Viewer: rollout restart refused" "forbidden" -- viewer rollout restart deployment "$RUN-web"
  expect_refused "Viewer: delete ConfigMap refused" "forbidden" -- viewer delete configmap "$RUN-cm"
  expect_refused "Viewer: delete Service refused" "forbidden" -- viewer delete service "$RUN-svc"
fi
expect_refused "Viewer: read Secrets refused" "forbidden" -- viewer get secrets

echo "== Editor negatives"
expect_refused "Editor: create RoleBinding refused" "forbidden" -- editor create rolebinding "$RUN-rb" --clusterrole=view --serviceaccount="$NS:default"
pod "$RUN-priv" "" ", privileged: true" | editor apply -f - >"$OUT/last" 2>&1 && fail "Editor: privileged pod refused (was allowed)" \
  || { grep -Eqi "forbidden|violates PodSecurity|privileged" "$OUT/last" && pass "Editor: privileged pod refused" || fail "Editor: privileged pod refused (other reason)"; }
pod "$RUN-host" "      volumes: [{name: host, hostPath: {path: /}}]" "" | editor apply -f - >"$OUT/last" 2>&1 && fail "Editor: hostPath pod refused (was allowed)" \
  || { grep -Eqi "forbidden|violates PodSecurity|hostPath" "$OUT/last" && pass "Editor: hostPath pod refused" || fail "Editor: hostPath pod refused (other reason)"; }
other=$RUN-other
if [ -n "${OWNER_KUBECONFIG:-}" ]; then owner -n "$NS" create serviceaccount "$other" >/dev/null 2>&1; fi
pod "$RUN-sa" "      serviceAccountName: $other" "" | editor apply -f - >"$OUT/last" 2>&1 && fail "Editor: pod with a non-usable ServiceAccount refused (was allowed)" \
  || { grep -Eqi "developer-usable|forbidden|not found" "$OUT/last" && pass "Editor: pod with a non-usable ServiceAccount refused" || fail "Editor: pod with a non-usable ServiceAccount refused (other reason)"; }
pod "$RUN-aud" "      volumes: [{name: tok, projected: {sources: [{serviceAccountToken: {audience: vault, path: token}}]}}]" "" | editor apply -f - >"$OUT/last" 2>&1 \
  && fail "Editor: projected token for another audience refused (was allowed)" \
  || { grep -Eqi "audience|developer-usable|denied" "$OUT/last" && pass "Editor: projected token for another audience refused" || fail "Editor: projected token for another audience refused (other reason)"; }
expect_refused "Editor: exec refused" "forbidden" -- editor exec "deployment/$RUN-web" -- true
expect_refused "Editor: port-forward refused (auth can-i)" "^no" -- editor auth can-i create pods --subresource=portforward
expect_refused "Editor: kube-system refused" "forbidden" -- k "$EDITOR_KUBECONFIG" -n kube-system create configmap "$RUN-x" --from-literal=a=1
expect_refused "Editor: create ServiceAccount refused" "forbidden" -- editor create serviceaccount "$RUN-sa2"
cat <<YAML | editor apply -f - >"$OUT/last" 2>&1 && fail "Editor: Service with externalIPs refused (was allowed)" \
  || { grep -Eqi "externalIPs|forbidden|denied" "$OUT/last" && pass "Editor: Service with externalIPs refused" || fail "Editor: Service with externalIPs refused (other reason)"; }
apiVersion: v1
kind: Service
metadata: {name: $RUN-ext, labels: {acceptance-run: $RUN}}
spec: {ports: [{port: 80, targetPort: 8080}], externalIPs: [203.0.113.10]}
YAML

# OK-269: PVCs and Ingresses are read-only for Editor (a PVC can claim a pre-provisioned PV; ingress annotations feed
# cluster-wide controllers).
expect_ok "Editor: list PVCs" editor get persistentvolumeclaims
expect_ok "Editor: list Ingresses" editor get ingresses.networking.k8s.io
cat <<YAML | editor apply -f - >"$OUT/last" 2>&1 && fail "Editor: create PVC refused (was allowed)" || { grep -Eqi "forbidden" "$OUT/last" && pass "Editor: create PVC refused" || fail "Editor: create PVC refused (other reason)"; }
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $RUN-pvc, labels: {acceptance-run: $RUN}}
spec: {accessModes: [ReadWriteOnce], volumeName: $RUN-pv, resources: {requests: {storage: 1Mi}}}
YAML
expect_refused "Editor: create Ingress refused" "forbidden" -- editor create ingress "$RUN-ing" --rule="acc.example/=$RUN-svc:80"

echo "== Editor cleanup checks"
expect_ok "Editor: delete ConfigMap" editor delete configmap "$RUN-cm"
expect_ok "Editor: delete Service" editor delete service "$RUN-svc"
expect_ok "Editor: delete Deployment" editor delete deployment "$RUN-web" "$RUN-plain" --wait=false

echo "== Super Admin"
case "$SUPERADMIN_EXPECT" in
  admin)
    : "${SUPERADMIN_KUBECONFIG:?SUPERADMIN_EXPECT=admin needs SUPERADMIN_KUBECONFIG}"
    expect_ok "Super Admin (owner switch on): create ConfigMap in kube-system" k "$SUPERADMIN_KUBECONFIG" -n kube-system create configmap "$RUN-admin" --from-literal=a=1
    expect_ok "Super Admin (owner switch on): delete ConfigMap in kube-system" k "$SUPERADMIN_KUBECONFIG" -n kube-system delete configmap "$RUN-admin"
    ;;
  none)
    if [ -n "${SUPERADMIN_KUBECONFIG:-}" ]; then
      expect_refused "Super Admin (owner switch off): no administration of kube-system" "forbidden|unauthorized|must be logged in" -- \
        k "$SUPERADMIN_KUBECONFIG" -n kube-system create configmap "$RUN-admin" --from-literal=a=1
    fi
    if [ -n "${OWNER_KUBECONFIG:-}" ]; then
      expect_refused "Owner switch off: no openkubes-super-admin ClusterRoleBinding" "not ?found" -- owner get clusterrolebinding openkubes-super-admin
    fi
    echo "      (Console check: the Super Admin's cluster page shows Native access 'Not provisioned' unless they hold an assignment.)"
    ;;
  "") echo "      skipped (set SUPERADMIN_EXPECT=admin or none)";;
  *) echo "SUPERADMIN_EXPECT must be admin or none"; FAILED=$((FAILED + 1));;
esac

echo "== Issuer guards (OK-269 A; owner kubeconfig impersonating the Console issuer)"
if [ -n "${OWNER_KUBECONFIG:-}" ]; then
  ISSUER=system:serviceaccount:openkubes-system:console-issuer
  issuer() { owner -n openkubes-access --as="$ISSUER" "$@"; }
  DEV_SA=$(k "$EDITOR_KUBECONFIG" auth whoami -o jsonpath='{.status.userInfo.username}' 2>/dev/null | sed 's/.*://')
  HEX=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  ANCHOR="$DEV_SA-cred-$HEX"
  anchor() { # $1 = name, $2 = type, $3 = extra top-level YAML
    printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: %s, labels: {openkubes.io/credential-anchor: %s, acceptance-run: %s}}\ntype: %s\n%s\n' "$1" "$DEV_SA" "$RUN" "$2" "$3"
  }
  case "$DEV_SA" in ok-dev-*) pass "Issuer guard: Editor identity is a Console ServiceAccount ($DEV_SA)";; *) fail "Issuer guard: Editor identity is a Console ServiceAccount (got '$DEV_SA')";; esac
  anchor "$ANCHOR" Opaque "" | issuer create -f - >"$OUT/last" 2>&1 && pass "Issuer guard: empty Opaque anchor allowed" || fail "Issuer guard: empty Opaque anchor allowed"
  UID_=$(owner -n openkubes-access get secret "$ANCHOR" -o jsonpath='{.metadata.uid}' 2>/dev/null)
  bound() { issuer create token "$DEV_SA" --bound-object-kind=Secret --bound-object-name="$ANCHOR" --bound-object-uid="$UID_" "$@"; }
  bound --duration=10m >/dev/null 2>"$OUT/last" && pass "Issuer guard: bound, API audience, 10 min allowed" || fail "Issuer guard: bound, API audience, 10 min allowed"
  expect_refused "Issuer guard: unbound token refused" "anchor|denied" -- issuer create token "$DEV_SA" --duration=10m
  expect_refused "Issuer guard: token for another audience refused" "audience|denied" -- bound --duration=10m --audience=vault
  expect_refused "Issuer guard: token beyond 24 h refused" "24 hours|denied" -- bound --duration=48h
  expect_refused "Issuer guard: token for a non-Console ServiceAccount refused" "Console ServiceAccounts|denied" -- issuer create token default --duration=10m
  data_anchor() { anchor "$DEV_SA-cred-$(printf %032x 1)" Opaque 'data: {k: dg==}' | issuer create -f -; }
  expect_refused "Issuer guard: anchor with data refused" "empty Opaque|denied" -- data_anchor
  expect_refused "Issuer guard: Secret outside the anchor pattern refused" "anchor|denied" -- issuer create secret generic "$RUN-loot"
  # RBAC already refuses (the issuer has no get/update on Secrets); the admission rule is the second line of defence.
  expect_refused "Issuer guard: issuer never updates Secrets" "never updates|denied|forbidden" -- issuer label secret "$ANCHOR" x=y
  legacy_token_secret() {
    printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: %s, labels: {acceptance-run: %s}, annotations: {kubernetes.io/service-account.name: %s}}\ntype: kubernetes.io/service-account-token\n' \
      "$RUN-legacy" "$RUN" "$DEV_SA" | owner -n openkubes-access create -f -
  }
  expect_refused "Token Secrets: none in openkubes-access, whoever writes" "token Secrets|denied" -- legacy_token_secret
  expect_ok "Issuer guard: issuer deletes its anchor" issuer delete secret "$ANCHOR"
  expect_refused "Self-token guard: issuer token beyond one hour refused" "one hour|denied" -- owner -n openkubes-system create token console-issuer --duration=2h
  expect_refused "Self-token guard: issuer token for another audience refused" "audience|denied" -- owner -n openkubes-system create token console-issuer --duration=1h --audience=vault
  expect_refused "Self-token guard: writer token beyond one hour refused" "one hour|denied" -- owner -n openkubes-system create token console-writer --duration=2h
  owner -n openkubes-system create token console-issuer --duration=1h >/dev/null 2>"$OUT/last" && pass "Self-token guard: 1 h API-audience seed allowed" || fail "Self-token guard: 1 h API-audience seed allowed"
else
  echo "      skipped (set OWNER_KUBECONFIG)"
fi

echo "== $PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
