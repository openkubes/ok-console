#!/usr/bin/env bash
# Qualification of installer/ok-console.sh for Console v1.4.1 on disposable kind clusters.
# Branch-only (qualify/ok-console-installer-1.4.1); not part of the installer.
#   kind-qualify.sh artifacts   published chart and image digests, keyless signatures, build provenance
#   kind-qualify.sh fresh       fresh installation with the installer default
#   kind-qualify.sh existing    existing v1.3.0 installation: detected, never changed by the installer;
#                               the chart's upgrade guard blocks an upgrade without the preflight;
#                               the documented preflight + upgrade keeps the data
set -euo pipefail

VERSION=1.4.1
PREVIOUS=1.3.0
CHART=oci://ghcr.io/openkubes/charts/ok-console
CHART_DIGEST=sha256:435cf694a9630c0619fa87bb862848b54c42ede97ce9f686918649f9243ed741
IMAGE=ghcr.io/openkubes/ok-console
IMAGE_INDEX=sha256:d3bb3d4b3f440b09620679153578df428a4a380fea1bc44ea7d6bb84a504b7be
IMAGE_AMD64=sha256:f387cd8ba2d1652fb5f40ec500e5dcc90954796d2b28b18e603ebc537149238f
IMAGE_ARM64=sha256:fd6100b1f732772fb328919efe2df0c7afaef3c168178b44aa026658ead42508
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
  expect "one Console replica (Console-managed Native Access default)" test "$(k get deploy ok-console-console -o jsonpath='{.spec.replicas} {.spec.strategy.type}')" = "1 Recreate"
  local rc; set +e; sh "$here/ok-console.sh" --version 1.4.0 > "$EVIDENCE/installer-1.4.0.txt" 2>&1; rc=$?; set -e
  expect "--version 1.4.0 is refused (exit $rc) and names the failed publication" bash -c "[ $rc -ne 0 ] && grep -q '1.4.0 was not a completed release' '$EVIDENCE/installer-1.4.0.txt'"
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
    echo "accounts $(psql_ "select count(*)||' '||md5(string_agg(row_to_json(a)::text, ',' order by id)) from ok_identity.accounts a")"
    echo "marker $(psql_ "select value from public.qualification_marker")"
  } > "$1"
}

durable() { # file: what an upgrade must keep
  {
    echo "pvc $(k get pvc ok-console-postgresql -o jsonpath='{.metadata.uid}')"
    echo "accounts $(psql_ "select count(*)||' '||string_agg(username||':'||administrator||':'||enabled, ',' order by id) from ok_identity.accounts")"
    echo "marker $(psql_ "select value from public.qualification_marker")"
  } > "$1"
}

existing() {
  sh "$here/ok-console.sh" --version "$PREVIOUS" | tee "$EVIDENCE/installer-$PREVIOUS.txt"
  check_running "$PREVIOUS"
  local password rc chartdir; password=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
  python3 "$here/qualify/bootstrap-admin.py" "$cfg" qualadmin "$password" | tee "$EVIDENCE/bootstrap-admin.txt"
  expect "local Super Admin created on v$PREVIOUS" grep -q 'Administrator qualadmin created' "$EVIDENCE/bootstrap-admin.txt"
  psql_ "create table public.qualification_marker(value text); insert into public.qualification_marker values ('kind-installer-$(date +%s)')" >/dev/null
  fingerprint "$EVIDENCE/fingerprint-before.txt"
  durable "$EVIDENCE/durable-before.txt"

  # 1. The installer never changes an existing installation.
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

  # 2. The chart's upgrade guard refuses an upgrade from 1.3.0 without the preflight acknowledgement.
  set +e; helm upgrade ok-console "$CHART" --version "$VERSION" --reuse-values -n "$NS" --kubeconfig "$cfg" > "$EVIDENCE/upgrade-without-preflight.txt" 2>&1; rc=$?; set -e
  cat "$EVIDENCE/upgrade-without-preflight.txt"
  expect "helm upgrade to $VERSION without the preflight is refused (exit $rc)" test "$rc" -ne 0
  expect "the refusal names the preflight" grep -q "preflight-1.4.0.sh" "$EVIDENCE/upgrade-without-preflight.txt"
  fingerprint "$EVIDENCE/fingerprint-after-guard.txt"
  expect "nothing changed by the refused upgrade" diff "$EVIDENCE/fingerprint-before.txt" "$EVIDENCE/fingerprint-after-guard.txt"

  # 3. The documented path: preflight (read-only), then helm upgrade with the acknowledgement.
  chartdir=$(mktemp -d); (cd "$chartdir" && helm pull "$CHART" --version "$VERSION" --untar)
  set +e; KUBECONFIG=$cfg bash "$chartdir/ok-console/files/upgrade/preflight-1.4.0.sh" --namespace "$NS" --release ok-console > "$EVIDENCE/preflight.txt" 2>&1; rc=$?; set -e
  cat "$EVIDENCE/preflight.txt"
  expect "preflight passes on the 1.3.0 installation (exit $rc)" test "$rc" -eq 0
  fingerprint "$EVIDENCE/fingerprint-after-preflight.txt"
  expect "the preflight changed nothing" diff "$EVIDENCE/fingerprint-before.txt" "$EVIDENCE/fingerprint-after-preflight.txt"
  # Run 52958141832 showed that the release notes' --reuse-values keeps the 1.3.0 chart's pinned image digest, so the
  # 1.4.1 templates run the 1.3.0 image and its migrations stop at 035. --reset-then-reuse-values (Helm >= 3.14) starts
  # from the new chart's defaults and keeps only the user's own overrides.
  helm upgrade ok-console "$CHART" --version "$VERSION" --reset-then-reuse-values --set upgrade.preflight=1.4.0 \
    -n "$NS" --kubeconfig "$cfg" --wait --timeout 10m > "$EVIDENCE/upgrade.txt" 2>&1 || { cat "$EVIDENCE/upgrade.txt"; fail "helm upgrade --reset-then-reuse-values with the preflight acknowledgement"; }
  pass "helm upgrade $PREVIOUS -> $VERSION with --reset-then-reuse-values and upgrade.preflight=1.4.0"
  k rollout status deploy/ok-console-console --timeout=5m >/dev/null
  check_running "$VERSION"
  durable "$EVIDENCE/durable-after-upgrade.txt"
  expect "upgrade kept the volume, the accounts and the data" diff "$EVIDENCE/durable-before.txt" "$EVIDENCE/durable-after-upgrade.txt"
  expect "migration 037 applied (ok_console.native_onboarding_requests exists)" test "$(psql_ "select to_regclass('ok_console.native_onboarding_requests') is not null")" = t
  expect "migration 036 applied (access_assignments.subject_id exists)" test "$(psql_ "select count(*) from information_schema.columns where table_schema='ok_console' and table_name='access_assignments' and column_name='subject_id'")" = 1

  # 4. The installer on the upgraded installation: same version, nothing changed.
  sh "$here/ok-console.sh" | tee "$EVIDENCE/installer-after-upgrade.txt"
  expect "installer default on the upgraded $VERSION: nothing changed" grep -q "already installed; nothing changed" "$EVIDENCE/installer-after-upgrade.txt"
}

"$1"
