#!/usr/bin/env bash
# OK-296 end-to-end qualification on a disposable kind cluster (hosted Linux runner only).
# Branch-only; not part of the installer. The runner's Docker config gets a rejected ghcr.io login:
#   1 signed v1.5.0 artifacts: chart digest and keyless signature, image index digest and signature
#   2 merged installer (324188ae): the chart pull fails (the defect); the cluster stays, no release
#   3 corrected installer on the same cluster: retry after the failed download installs Console 1.5.0
#   4 the runner's Docker config (login and context) is unchanged, no temporary files remain
#   5 existing installation protection: same version = nothing changed; another version = STOP, nothing changed
set -euo pipefail
VERSION=1.5.0
CHART=oci://ghcr.io/openkubes/charts/ok-console
CHART_DIGEST=sha256:a84218a216f387a9fe44fa600edbe9db59df44b9becd8bc27c75adf7af320be6
IMAGE=ghcr.io/openkubes/ok-console
IMAGE_INDEX=sha256:ed8dc495effb6bbd72d684f47e5071294e1a22c0b2184ec4305d6bf8ad41d805
IMAGE_AMD64=sha256:2a5bb80d3e1992e5f0923f2089051f0e8156056b6a4e5c2a03cd6f646a6a126d
IDENTITY=https://github.com/openkubes/ok-console/.github/workflows/publish-release.yaml@refs/tags/console-v${VERSION}
ISSUER=https://token.actions.githubusercontent.com
here=$(cd "$(dirname "$0")" && pwd)
FIXED=$here/../../ok-console.sh
BASELINE=$here/baseline-ok-console.sh
EVIDENCE=${EVIDENCE:-$PWD/evidence}; mkdir -p "$EVIDENCE"
pass() { echo "PASS $*" | tee -a "$EVIDENCE/summary.txt"; }
fail() { echo "FAIL $*" | tee -a "$EVIDENCE/summary.txt"; exit 1; }
expect() { local n=$1; shift; if "$@"; then pass "$n"; else fail "$n"; fi; }
k() { kubectl --kubeconfig "$HOME/.kube/ok-console" "$@"; }
T=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ok296-tmp.XXXXXX")
{ echo "helm: $(helm version --short)"; echo "kind: $(kind version)"; echo "fixed sha256: $(sha256sum "$FIXED" | cut -c1-64)"; echo "baseline sha256: $(sha256sum "$BASELINE" | cut -c1-64)"; } | tee "$EVIDENCE/environment.txt"

# 1 signed artifacts (anonymous, isolated registry config)
anon=$(mktemp -d); printf '{"auths":{"ghcr.io":{}}}\n' > "$anon/config.json"
out=$(cd "$(mktemp -d)" && DOCKER_CONFIG=$anon HELM_REGISTRY_CONFIG=$anon/config.json helm pull "$CHART" --version "$VERSION" 2>&1); echo "$out" > "$EVIDENCE/helm-pull.txt"
expect "chart $VERSION digest equals the release" test "$(awk '/^Digest:/ {print $2}' <<<"$out")" = "$CHART_DIGEST"
DOCKER_CONFIG=$anon cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "${CHART#oci://}@$CHART_DIGEST" > "$EVIDENCE/cosign-chart.json" 2>&1
pass "chart signature: keyless, publish-release.yaml@refs/tags/console-v$VERSION"
DOCKER_CONFIG=$anon cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$IMAGE@$IMAGE_INDEX" > "$EVIDENCE/cosign-image.json" 2>&1
pass "image index signature: keyless, publish-release.yaml@refs/tags/console-v$VERSION"

# the user's Docker setup: a rejected ghcr.io login plus a named context
mkdir -p "$HOME/.docker"; [ -f "$HOME/.docker/config.json" ] && cp "$HOME/.docker/config.json" "$T/runner-docker-config.json"
docker context create ok296-user --docker host=unix:///var/run/docker.sock >/dev/null
python3 - "$HOME/.docker/config.json" <<'P'
import json, os, sys, base64
p = sys.argv[1]; c = json.load(open(p)) if os.path.exists(p) else {}
c.setdefault("auths", {})["ghcr.io"] = {"auth": base64.b64encode(b"ok296-stale:rejected-token").decode()}
c["currentContext"] = "ok296-user"; json.dump(c, open(p, "w"))
P
before=$(sha256sum "$HOME/.docker/config.json" | cut -c1-64); ctx_before=$(docker context show)
expect "seeded: the user's Docker context is ok296-user" test "$ctx_before" = ok296-user

# 2 merged installer reproduces the defect
set +e; out=$(TMPDIR=$T timeout 20m sh "$BASELINE" 2>&1); rc=$?; set -e; echo "$out" > "$EVIDENCE/baseline-install.log"
expect "merged installer: fails at the chart pull (the defect)" sh -c '[ "$1" -ne 0 ] && case "$2" in *"helm could not install the Console"*) exit 0;; esac; exit 1' _ "$rc" "$out"
grep -oiE '(403|denied|unauthorized)[^"]{0,60}' <<<"$out" | head -3 > "$EVIDENCE/baseline-refusal.txt" || true
expect "merged installer: registry refused the rejected login" test -s "$EVIDENCE/baseline-refusal.txt"
expect "merged installer: cluster created, no release installed" sh -c 'kind get clusters | grep -qx ok-console && [ "$(helm list --kubeconfig "$1" -n openkubes -q)" = "" ]' _ "$HOME/.kube/ok-console"

# 3 corrected installer: retry on the same cluster
set +e; out=$(TMPDIR=$T timeout 25m sh "$FIXED" 2>&1); rc=$?; set -e; echo "$out" > "$EVIDENCE/fixed-install.log"
expect "corrected installer: retry after the failed download succeeds" test "$rc" -eq 0
expect "corrected installer: reused the existing cluster" grep -q "Using the existing kind cluster ok-console" <<<"$out"
helm list --kubeconfig "$HOME/.kube/ok-console" -n openkubes -o json > "$EVIDENCE/helm-list.json"
expect "release ok-console-$VERSION deployed, revision 1" python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert len(r)==1 and r[0]["chart"]=="ok-console-"+sys.argv[2] and r[0]["status"]=="deployed" and r[0]["revision"]=="1"' "$EVIDENCE/helm-list.json" "$VERSION"
spec=$(k -n openkubes get deploy ok-console-console -o jsonpath='{.spec.template.spec.containers[*].image}')
ids=$(k -n openkubes get pods -o jsonpath='{range .items[*]}{range .status.containerStatuses[*]}{.imageID}{"\n"}{end}{end}' | grep "/openkubes/ok-console@" || true)
printf 'deployment: %s\npods:\n%s\n' "$spec" "$ids" > "$EVIDENCE/console-image.txt"
expect "Console deployment pins the signed image index $IMAGE_INDEX" grep -q "$IMAGE@$IMAGE_INDEX" <<<"$spec"
expect "running Console pod image is the signed release" sh -c '[ -n "$1" ] && ! printf "%s\n" "$1" | grep -vqE "@($2|$3)\$"' _ "$ids" "$IMAGE_INDEX" "$IMAGE_AMD64"
expect "Console rollout complete" k -n openkubes rollout status deploy/ok-console-console --timeout=60s

# 4 user's setup untouched
expect "the user's ~/.docker/config.json (rejected login, context) is unchanged" test "$(sha256sum "$HOME/.docker/config.json" | cut -c1-64)" = "$before"
expect "the user's Docker context is still ok296-user" test "$(docker context show)" = ok296-user
expect "no installer temporary files remain" sh -c '! ls "$1" | grep -q "^ok-console\."' _ "$T"

# 5 existing installation protection
set +e; out=$(TMPDIR=$T timeout 5m sh "$FIXED" 2>&1); rc=$?; set -e; echo "$out" > "$EVIDENCE/rerun-same-version.log"
expect "same version again: nothing changed" sh -c '[ "$1" -eq 0 ] && case "$2" in *"already installed; nothing changed"*) exit 0;; esac; exit 1' _ "$rc" "$out"
set +e; out=$(TMPDIR=$T timeout 5m sh "$FIXED" --version 1.4.1 2>&1); rc=$?; set -e; echo "$out" > "$EVIDENCE/rerun-other-version.log"
expect "other version: STOP, never upgrades or downgrades" sh -c '[ "$1" -ne 0 ] && case "$2" in *"Console 1.5.0 is already installed"*"never upgrades"*) exit 0;; esac; exit 1' _ "$rc" "$out"
expect "release still revision 1 after both reruns" test "$(helm list --kubeconfig "$HOME/.kube/ok-console" -n openkubes -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["revision"])')" = 1
expect "no installer temporary files remain after reruns" sh -c '! ls "$1" | grep -q "^ok-console\."' _ "$T"
echo "kind end-to-end: $(grep -c ^PASS "$EVIDENCE/summary.txt") passed" | tee -a "$EVIDENCE/summary.txt"
