#!/usr/bin/env bash
# Qualifies the release publication scripts (oci-image.sh, publication-state.sh) against a registry that exists only
# for this run, using an image already unpacked by `oci-image.sh layouts`: the hosted qualification workflow passes the
# real Console image, local qualification may pass any two-platform image. Nothing is published anywhere else.
#
#   qualify-publication.sh <work-dir from layouts> <index digest> [registry host:port]
#
# Covered: digest-preserving publication and promotion, every publication state (fresh, resume, published,
# inconsistent) including runs interrupted after the candidate push, after the chart push and after a partial
# promotion, the old-workflow case (release tag without chart), an unsigned image, a tag that serves another image,
# a wrong expected digest, a tampered blob, an unreachable registry and a stale vulnerability database.
# Signatures: a stub `cosign verify` accepts exactly the digests this run "signed" (keyless signing needs the real
# workflow identity and is qualified by the release run itself).
set -Eeuo pipefail

work=${1:?work dir from oci-image.sh layouts} digest=${2:?index digest} registry=${3:-localhost:5000}
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
oci="$here/oci-image.sh"; state="$here/publication-state.sh"
version=$(awk '/^version:/ {print $2}' "$root/deploy/helm/openkubes-console/Chart.yaml")
export OKC_REGISTRY_INSECURE=1 CHART_NAME=ok-console SIGNER_IDENTITY=qualification
scratch=$(mktemp -d); trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/bin"; : > "$scratch/signed"
cat > "$scratch/bin/cosign" <<EOF
#!/usr/bin/env bash
[[ \$1 == verify ]] || exit 2
ref=\${@: -1}
[[ -e "$scratch/cosign-down" ]] && { echo "Error: getting Rekor public keys: connection refused" >&2; exit 1; }
grep -qxF "\${ref##*@}" "$scratch/signed" || { echo "Error: no matching signatures: no signatures found" >&2; exit 1; }
EOF
chmod +x "$scratch/bin/cosign"; export PATH="$scratch/bin:$PATH"
sign() { echo "$1" >> "$scratch/signed"; }
amd64=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['manifests'][0]['digest'])" "$work/amd64/index.json")

failures=0
check() { if [[ $2 == "$3" ]]; then echo "PASS $1"; else echo "FAIL $1: expected [$3], got [$2]"; failures=$((failures + 1)); fi; }
fails() { local name=$1; shift; if "$@" >"$scratch/out" 2>&1; then echo "FAIL $name: succeeded"; failures=$((failures + 1)); else echo "PASS $name ($(tail -1 "$scratch/out" | cut -c1-120))"; fi; }
use() { export IMAGE_NAME="$registry/q$1/ok-console" CHART_REPOSITORY="$registry/q$1/charts"; }
state_of() { "$state" "$version" 2>/dev/null | awk -F= '$1=="state"{print $2}'; }
chart() { # push the chart pinned to $1 into the current chart repository; prints the chart digest
  local package; package=$("$root/deploy/helm/package-release.sh" "$version" "$1" "$scratch/dist-$RANDOM" "$IMAGE_NAME")
  helm push "$package" "oci://$CHART_REPOSITORY" --plain-http >/dev/null 2>&1
  "$oci" digest "$CHART_REPOSITORY/$CHART_NAME:$version"
}
run=$(date +%s)

echo "== image $digest, chart version $version, registry $registry"
use "$run-a"
check "fresh: nothing published" "$(state_of)" fresh
"$oci" push "$work" "$IMAGE_NAME:sha-qualification" "$digest" >/dev/null
check "push: the registry serves the scanned index digest" "$("$oci" digest "$IMAGE_NAME:sha-qualification")" "$digest"
check "push: the amd64 manifest is served unchanged" "$("$oci" digest "$IMAGE_NAME@$amd64")" "$amd64"
check "interrupted after the candidate push: still fresh (candidate tag is no release tag)" "$(state_of)" fresh
sign "$digest"
chart_digest=$(chart "$digest")
check "interrupted after the chart push: resume" "$(state_of)" resume
check "resume reports the pinned image" "$("$state" "$version" 2>/dev/null | awk -F= '$1=="digest"{print $2}')" "$digest"
"$oci" promote "$IMAGE_NAME" "$digest" "$version" >/dev/null
check "interrupted after a partial promotion: resume" "$(state_of)" resume
"$oci" promote "$IMAGE_NAME" "$digest" "$version" "console-v$version" >/dev/null
check "promotion again is idempotent; chart not yet signed: resume" "$(state_of)" resume
sign "$chart_digest"
check "complete: published" "$(state_of)" published
check "promote: release tag serves the scanned index" "$("$oci" digest "$IMAGE_NAME:console-v$version")" "$digest"

use "$run-b"
"$oci" push "$work" "$IMAGE_NAME:sha-qualification" "$digest" >/dev/null
"$oci" promote "$IMAGE_NAME" "$digest" "$version" "console-v$version" >/dev/null
check "release tags without a chart (the failed 1.4.0 case): inconsistent" "$(state_of)" inconsistent

use "$run-c"
"$oci" push "$work" "$IMAGE_NAME:sha-qualification" "$digest" >/dev/null
unsigned_chart=$(chart "$amd64")
check "chart pins an image without this workflow's signature: inconsistent" "$(state_of)" inconsistent

use "$run-d"
"$oci" push "$work" "$IMAGE_NAME:sha-qualification" "$digest" >/dev/null
chart "$digest" >/dev/null
"$oci" promote "$IMAGE_NAME" "$amd64" "$version" >/dev/null
check "a release tag serves another image than the chart pins: inconsistent" "$(state_of)" inconsistent
touch "$scratch/cosign-down"
fails "a signature service failure stops the state check instead of reporting inconsistent" "$state" "$version"
rm -f "$scratch/cosign-down"

use "$run-e"
fails "push refuses when the registry would serve another digest than the scanned one" \
  "$oci" push "$work" "$IMAGE_NAME:sha-qualification" "sha256:$(printf '0%.0s' {1..64})"
fails "promote refuses a digest that is not published" "$oci" promote "$IMAGE_NAME" "sha256:$(printf '1%.0s' {1..64})" "$version"
fails "digest refuses an unreachable registry instead of reporting absent" "$oci" digest "127.0.0.1:9/none/ok-console:1"

tampered="$scratch/tampered"; mkdir -p "$tampered/src"; cp -R "$work/oci/." "$tampered/src/"
layer=$(python3 - "$tampered/src" <<'PY'
import json, os, sys
oci = sys.argv[1]; b = lambda d: os.path.join(oci, 'blobs', 'sha256', d.split(':')[1])
index = json.load(open(b(json.load(open(os.path.join(oci, 'index.json')))['manifests'][0]['digest'])))
manifest = json.load(open(b(index['manifests'][0]['digest'])))
print(b(manifest['layers'][-1]['digest']))
PY
)
rm -f "$layer"; printf 'tampered' > "$layer"
tar -cf "$tampered/archive.tar" -C "$tampered/src" .
fails "layouts refuses a blob that does not match its digest" "$oci" layouts "$tampered/archive.tar" "$tampered/work"
printf '{"UpdatedAt":"2026-01-01T00:00:00.000000000Z"}' > "$scratch/old.json"
fails "db-age refuses a stale vulnerability database" "$oci" db-age "$scratch/old.json" 24
printf '{"UpdatedAt":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%S.000000000Z)" > "$scratch/new.json"
check "db-age accepts a current vulnerability database" "$("$oci" db-age "$scratch/new.json" 24 | cut -d= -f1)" db_updated

echo "RESULT $([[ $failures == 0 ]] && echo PASS || echo "FAIL ($failures)")"
exit $(( failures > 0 ))
