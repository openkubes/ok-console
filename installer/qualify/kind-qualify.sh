#!/usr/bin/env bash
# Qualification of installer/ok-console.sh for Console v1.2.5 on disposable kind clusters.
# Branch-only (qualify/ok-console-installer-1.2.5); not part of the installer.
#   kind-qualify.sh artifacts   published chart and image digests and keyless signatures
#   kind-qualify.sh fresh       fresh installation with the installer default
#   kind-qualify.sh upgrade     v0.1.5 via the installer, real data, then the installer default (v1.2.5)
set -euo pipefail

VERSION=1.2.5
CHART=oci://ghcr.io/openkubes/charts/ok-console
CHART_DIGEST=sha256:c202e6929d2e8e9a75fa29c19df3eb137b1574b74829cf831329bf5f7505a6c4
IMAGE=ghcr.io/openkubes/ok-console
IMAGE_INDEX=sha256:e32db61200f9ee0d3fc68d8a0121bad4a2d624834f1b02216f15e4ffa34863e0
IMAGE_AMD64=sha256:317d90e46e8da37d8caab037851c6650958b64a638072f88b15d5d64dc9f0370
IMAGE_ARM64=sha256:d231f23df84c232171c32607612ed3bb0475e146cb0494560d98140922206f25
IDENTITY=https://github.com/openkubes/ok-console/.github/workflows/publish-release.yaml@refs/tags/console-v${VERSION}
OBSERVER_IDENTITY='^https://github\.com/openkubes/openkubes/\.github/workflows/publish-console-observed-state-producer\.yaml@refs/tags/console-observer-dev-v'
ISSUER=https://token.actions.githubusercontent.com
NS=openkubes
here=$(cd "$(dirname "$0")/.." && pwd)
EVIDENCE=${EVIDENCE:-$PWD/evidence}
mkdir -p "$EVIDENCE"

pass() { echo "PASS $*" | tee -a "$EVIDENCE/summary.txt"; }
fail() { echo "FAIL $*" | tee -a "$EVIDENCE/summary.txt"; exit 1; }
expect() { local name=$1; shift; if "$@"; then pass "$name"; else fail "$name"; fi; }

artifacts() {
  local out digest values observer
  out=$(cd "$(mktemp -d)" && helm pull "$CHART" --version "$VERSION" 2>&1); echo "$out" > "$EVIDENCE/helm-pull.txt"
  digest=$(awk '/^Digest:/ {print $2}' <<<"$out")
  expect "chart $VERSION OCI digest equals the release ($CHART_DIGEST)" test "$digest" = "$CHART_DIGEST"
  cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "${CHART#oci://}@$CHART_DIGEST" > "$EVIDENCE/cosign-chart.json"
  pass "chart signature: keyless, publish-release.yaml@refs/tags/console-v$VERSION"
  digest=$(docker buildx imagetools inspect "$IMAGE:console-v$VERSION" --format '{{json .Manifest}}' | jq -r .digest)
  expect "image index console-v$VERSION equals the release ($IMAGE_INDEX)" test "$digest" = "$IMAGE_INDEX"
  docker buildx imagetools inspect "$IMAGE@$IMAGE_INDEX" --format '{{json .Manifest}}' > "$EVIDENCE/image-index.json"
  expect "linux/amd64 manifest $IMAGE_AMD64" jq -e --arg d "$IMAGE_AMD64" '.manifests[] | select(.platform.architecture=="amd64" and .platform.os=="linux") | .digest == $d' "$EVIDENCE/image-index.json"
  expect "linux/arm64 manifest $IMAGE_ARM64" jq -e --arg d "$IMAGE_ARM64" '.manifests[] | select(.platform.architecture=="arm64" and .platform.os=="linux") | .digest == $d' "$EVIDENCE/image-index.json"
  cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$IMAGE@$IMAGE_INDEX" > "$EVIDENCE/cosign-image.json"
  pass "image signature: keyless, publish-release.yaml@refs/tags/console-v$VERSION"
  values=$(helm show values "$CHART" --version "$VERSION"); echo "$values" > "$EVIDENCE/chart-values.yaml"
  expect "chart pins the Console image to the release index digest" grep -q "^  digest: \"$IMAGE_INDEX\"" <<<"$values"
  observer=$(grep -E '^  image: "ghcr.io/openkubes/observed-state-producer@sha256:[0-9a-f]{64}"' <<<"$values" | sed -E 's/^  image: "([^"]+)".*/\1/')
  expect "chart pins the observer image by digest" test -n "$observer"
  cosign verify --certificate-identity-regexp "$OBSERVER_IDENTITY" --certificate-oidc-issuer "$ISSUER" "$observer" > "$EVIDENCE/cosign-observer.json"
  pass "observer image signature: keyless, Producer publication ($observer)"
  expect "chart pins PostgreSQL by digest" grep -qE 'image: postgres:16-alpine@sha256:[0-9a-f]{64}' <<<"$values"
}

cfg=$HOME/.kube/ok-console
k() { kubectl --kubeconfig "$cfg" -n "$NS" "$@"; }
psql_() { k exec statefulset/ok-console-postgresql -- psql -U postgres -d ok_console -tAc "$1"; }

check_running() { # version
  local status chart image
  status=$(helm --kubeconfig "$cfg" -n "$NS" list -o json | jq -r '.[] | select(.name=="ok-console") | .status + " " + .chart')
  expect "helm release deployed with chart ok-console-$1" test "$status" = "deployed ok-console-$1"
  image=$(k get deploy ok-console-console -o jsonpath='{.spec.template.spec.containers[0].image}')
  if [ "$1" = "$VERSION" ]; then expect "Console runs the signed release image ($image)" test "$image" = "$IMAGE@$IMAGE_INDEX"; fi
  k get pods -o wide > "$EVIDENCE/pods-$1.txt"
  k port-forward svc/ok-console-console 18443:8787 >/dev/null 2>&1 & local pf=$!
  local code=000 i
  for i in $(seq 1 30); do code=$(curl -ks -o /dev/null -w '%{http_code}' https://127.0.0.1:18443/ || true); [ "$code" = 200 ] && break; sleep 2; done
  kill "$pf" 2>/dev/null || true
  expect "Console answers HTTPS 200 ($1)" test "$code" = 200
}

fresh() {
  sh "$here/ok-console.sh" | tee "$EVIDENCE/installer-fresh.txt"
  check_running "$VERSION"
  expect "setup code available on a fresh installation" bash -c "kubectl --kubeconfig '$cfg' -n $NS exec deploy/ok-console-console -- /nodejs/bin/node bff/cli/setupCode.mjs | grep -q '^Setup code: '"
}

fingerprint() { # file
  {
    echo "pvc $(k get pvc ok-console-postgresql -o jsonpath='{.metadata.uid}')"
    for s in ok-console-generated ok-console-tls ok-console-console-database; do
      echo "secret $s $(k get secret "$s" -o jsonpath='{.data}' | sha256sum | cut -c1-64)"
    done
    echo "accounts $(psql_ "select count(*)||' '||md5(string_agg(id||username||salt||verifier||administrator||enabled||revision, ',' order by id)) from ok_identity.accounts")"
    echo "marker $(psql_ "select value from public.qualification_marker")"
  } > "$1"
}

upgrade() {
  sh "$here/ok-console.sh" --version 0.1.5 | tee "$EVIDENCE/installer-0.1.5.txt"
  check_running 0.1.5
  local password; password=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
  python3 "$here/qualify/bootstrap-admin.py" "$cfg" qualadmin "$password" | tee "$EVIDENCE/bootstrap-admin.txt"
  expect "local Super Admin created on v0.1.5" grep -q 'Administrator qualadmin created' "$EVIDENCE/bootstrap-admin.txt"
  psql_ "create table public.qualification_marker(value text); insert into public.qualification_marker values ('kind-installer-$(date +%s)')" >/dev/null
  helm --kubeconfig "$cfg" -n "$NS" get values ok-console -o yaml > "$EVIDENCE/values-0.1.5.yaml"
  fingerprint "$EVIDENCE/fingerprint-before.txt"
  sh "$here/ok-console.sh" | tee "$EVIDENCE/installer-upgrade.txt"
  check_running "$VERSION"
  expect "helm history shows the direct upgrade 0.1.5 -> $VERSION" bash -c "helm --kubeconfig '$cfg' -n $NS history ok-console -o json | jq -e '[.[].chart] == [\"ok-console-0.1.5\",\"ok-console-$VERSION\"]' >/dev/null"
  fingerprint "$EVIDENCE/fingerprint-after.txt"
  helm --kubeconfig "$cfg" -n "$NS" get values ok-console -o yaml > "$EVIDENCE/values-$VERSION.yaml"
  expect "release configuration (user values) unchanged" diff "$EVIDENCE/values-0.1.5.yaml" "$EVIDENCE/values-$VERSION.yaml"
  expect "database volume, Secrets, local accounts and data preserved" diff "$EVIDENCE/fingerprint-before.txt" "$EVIDENCE/fingerprint-after.txt"
  expect "migrations 031 and 032 applied" test "$(psql_ "select count(*) from information_schema.tables where table_schema='ok_console' and table_name in ('platform_settings','catalog_deployments')")" = 2
  expect "existing administrator recognized after upgrade (setup code refused)" bash -c "kubectl --kubeconfig '$cfg' -n $NS exec deploy/ok-console-console -- /nodejs/bin/node bff/cli/setupCode.mjs 2>&1 | grep -q 'already set up'"
}

"$1"
