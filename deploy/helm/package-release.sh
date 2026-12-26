#!/usr/bin/env bash
# Packages the ok-console chart for release with the Console image pinned by digest. Used by the release workflow
# (.github/workflows/publish-release.yaml) and by local qualification, so both run the same packaging.
#
#   package-release.sh <version> <console-digest> <out-dir> [console-repository] [observer-image]
#
# The observer image must already be digest-pinned in values.yaml (the release commit pins the published Producer).
# A local qualification may pass its own repository and observer image; a release passes neither.
set -Eeuo pipefail

version=${1:?version}
digest=${2:?console image digest}
out=${3:?output directory}
repository=${4:-}
observer=${5:-}
chart_dir=$(cd "$(dirname "$0")/openkubes-console" && pwd)

[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "console digest must be sha256:<64 hex>" >&2; exit 1; }
chart_version=$(awk '/^version:/ {print $2}' "$chart_dir/Chart.yaml")
[[ $chart_version == "$version" ]] || { echo "chart version $chart_version does not match release $version" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$chart_dir" "$work/ok-console"
values="$work/ok-console/values.yaml"

replace_once() { # <expected line> <new line>
  [[ $(grep -cxF -- "$1" "$values") == 1 ]] || { echo "values.yaml: expected exactly one line: $1" >&2; exit 1; }
  local tmp="$values.tmp"
  awk -v old="$1" -v new="$2" '$0 == old {print new; next} {print}' "$values" > "$tmp" && mv "$tmp" "$values"
}
replace_once '  digest: ""' "  digest: \"$digest\""
[[ -z $repository ]] || replace_once '  repository: ghcr.io/openkubes/ok-console' "  repository: $repository"
if [[ -n $observer ]]; then
  # observer.image is the only two-space "image:" key in values.yaml.
  replace_once "$(grep -E '^  image: ' "$values")" "  image: \"$observer\""
fi
grep -qE '^  image: "[^" @]+@sha256:[0-9a-f]{64}"' "$values" \
  || { echo "observer.image must be pinned by digest in values.yaml" >&2; exit 1; }

# The release must install with no values at all.
helm template ok-console "$work/ok-console" --namespace openkubes > /dev/null
mkdir -p "$out"
helm package "$work/ok-console" --destination "$out" > /dev/null
echo "$out/ok-console-$version.tgz"
