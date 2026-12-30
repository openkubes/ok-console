#!/usr/bin/env bash
# Qualification of installer/ok-console.sh for Console v1.2.7 on disposable kind clusters.
# Branch-only (qualify/ok-console-installer-1.2.7); not part of the installer.
#   kind-qualify.sh artifacts   published chart and image digests, keyless signatures, build provenance
#   kind-qualify.sh fresh       fresh installation with the installer default
#   kind-qualify.sh existing    existing v1.2.5 installation: detected, never changed
set -euo pipefail

VERSION=1.2.7
PREVIOUS=1.2.5
CHART=oci://ghcr.io/openkubes/charts/ok-console
CHART_DIGEST=sha256:3a14b533dc55871344b7fd4653bd39652e03bd8ac4b06de86b17d53e0d0f6b69
IMAGE=ghcr.io/openkubes/ok-console
IMAGE_INDEX=sha256:f37e389fe6725ab2f5b8b1ba4a7de590c015e2a14904778669b879d80ea0dc35
IMAGE_AMD64=sha256:dc4a5842e52b13256dfc26f2038e362aefc1e3869da0f0cd773481237fdf3fe9
IMAGE_ARM64=sha256:8c39e3e2959ab968282cd68d02b8deb732a1705688ed7f19a6473ec89f516d2b
WORKFLOW=.github/workflows/publish-release.yaml
IDENTITY=https://github.com/openkubes/ok-console/${WORKFLOW}@refs/tags/console-v${VERSION}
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
  gh attestation verify "$CHART@$CHART_DIGEST" --repo openkubes/ok-console --signer-workflow "openkubes/ok-console/$WORKFLOW" --source-ref "refs/tags/console-v$VERSION" > "$EVIDENCE/provenance-chart.txt"
  pass "chart build provenance: GitHub attestation from publish-release.yaml@console-v$VERSION"
  digest=$(docker buildx imagetools inspect "$IMAGE:$VERSION" --format '{{json .Manifest}}' | jq -r .digest)
  expect "image index $VERSION equals the release ($IMAGE_INDEX)" test "$digest" = "$IMAGE_INDEX"
  docker buildx imagetools inspect "$IMAGE@$IMAGE_INDEX" --format '{{json .Manifest}}' > "$EVIDENCE/image-index.json"
  expect "linux/amd64 manifest $IMAGE_AMD64" jq -e --arg d "$IMAGE_AMD64" '.manifests[] | select(.platform.architecture=="amd64" and .platform.os=="linux") | .digest == $d' "$EVIDENCE/image-index.json"
  expect "linux/arm64 manifest $IMAGE_ARM64" jq -e --arg d "$IMAGE_ARM64" '.manifests[] | select(.platform.architecture=="arm64" and .platform.os=="linux") | .digest == $d' "$EVIDENCE/image-index.json"
  cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$IMAGE@$IMAGE_INDEX" > "$EVIDENCE/cosign-image.json"
  pass "image signature: keyless, publish-release.yaml@refs/tags/console-v$VERSION"
  gh attestation verify "oci://$IMAGE@$IMAGE_INDEX" --repo openkubes/ok-console --signer-workflow "openkubes/ok-console/$WORKFLOW" --source-ref "refs/tags/console-v$VERSION" > "$EVIDENCE/provenance-image.txt"
  pass "image build provenance: GitHub attestation from publish-release.yaml@console-v$VERSION"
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
  local status image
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
  expect "fresh install used helm install (revision 1)" test "$(helm --kubeconfig "$cfg" -n "$NS" history ok-console -o json | jq -r '[.[].revision] | join(",")')" = 1
  expect "summary prints port-forward, setup code and CA export" grep -q "port-forward svc/ok-console-console 8443:8787" "$EVIDENCE/installer-fresh.txt"
  k get secret ok-console-tls -o jsonpath='{.data.ca\.crt}' | base64 -d | openssl x509 -noout -subject > "$EVIDENCE/ca-subject.txt"
  pass "CA export command works ($(cat "$EVIDENCE/ca-subject.txt"))"
  expect "setup code available on a fresh installation" bash -c "kubectl --kubeconfig '$cfg' -n $NS exec deploy/ok-console-console -- /nodejs/bin/node bff/cli/setupCode.mjs | grep -q '^Setup code: '"
}

fingerprint() { # file
  {
    echo "helm $(helm --kubeconfig "$cfg" -n "$NS" history ok-console -o json | jq -c '[.[] | {revision, chart, status}]')"
    echo "deployment $(k get deploy ok-console-console -o jsonpath='{.metadata.uid} {.metadata.generation} {.spec.template.spec.containers[0].image}')"
    echo "pods $(k get pods -l app.kubernetes.io/instance=ok-console -o jsonpath='{range .items[*]}{.metadata.uid}{" "}{end}')"
    echo "pvc $(k get pvc ok-console-postgresql -o jsonpath='{.metadata.uid}')"
    for s in ok-console-generated ok-console-tls ok-console-console-database; do
      echo "secret $s $(k get secret "$s" -o jsonpath='{.data}' | sha256sum | cut -c1-64)"
    done
    echo "accounts $(psql_ "select count(*)||' '||md5(string_agg(id||username||salt||verifier||administrator||enabled||revision, ',' order by id)) from ok_identity.accounts")"
    echo "marker $(psql_ "select value from public.qualification_marker")"
  } > "$1"
}

existing() {
  sh "$here/ok-console.sh" --version "$PREVIOUS" | tee "$EVIDENCE/installer-$PREVIOUS.txt"
  check_running "$PREVIOUS"
  local password rc; password=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
  python3 "$here/qualify/bootstrap-admin.py" "$cfg" qualadmin "$password" | tee "$EVIDENCE/bootstrap-admin.txt"
  expect "local Super Admin created on v$PREVIOUS" grep -q 'Administrator qualadmin created' "$EVIDENCE/bootstrap-admin.txt"
  psql_ "create table public.qualification_marker(value text); insert into public.qualification_marker values ('kind-installer-$(date +%s)')" >/dev/null
  fingerprint "$EVIDENCE/fingerprint-before.txt"

  set +e; sh "$here/ok-console.sh" > "$EVIDENCE/installer-default-on-$PREVIOUS.txt" 2>&1; rc=$?; set -e
  cat "$EVIDENCE/installer-default-on-$PREVIOUS.txt"
  expect "installer default ($VERSION) on existing $PREVIOUS stops (exit $rc)" test "$rc" -ne 0
  expect "stop message names the installed version and the upgrade steps" grep -q "Console $PREVIOUS is already installed.*never upgrades an existing installation" "$EVIDENCE/installer-default-on-$PREVIOUS.txt"
  expect "stop message links the release notes" grep -q "releases/tag/console-v$VERSION" "$EVIDENCE/installer-default-on-$PREVIOUS.txt"
  fingerprint "$EVIDENCE/fingerprint-after-default.txt"
  expect "nothing changed: release, Deployment, pods, volume, Secrets, accounts, data" diff "$EVIDENCE/fingerprint-before.txt" "$EVIDENCE/fingerprint-after-default.txt"

  sh "$here/ok-console.sh" --version "$PREVIOUS" | tee "$EVIDENCE/installer-same-version.txt"
  expect "explicit --version $PREVIOUS on the same installation: nothing changed (exit 0)" grep -q "already installed; nothing changed" "$EVIDENCE/installer-same-version.txt"
  fingerprint "$EVIDENCE/fingerprint-after-same.txt"
  expect "still unchanged after the same-version run" diff "$EVIDENCE/fingerprint-before.txt" "$EVIDENCE/fingerprint-after-same.txt"
  check_running "$PREVIOUS"
}

"$1"
