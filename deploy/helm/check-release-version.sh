#!/usr/bin/env bash
# Console v1.2.4 WP03: the release workflow builds a release image only when the tag version is plain
# MAJOR.MINOR.PATCH and equals the chart version, the chart appVersion and package.json. That version becomes the
# image's release marker (OK_CONSOLE_RELEASE), which the Console shows in its navigation footer.
#
#   check-release-version.sh <version> [repository-root]
set -Eeuo pipefail

version=${1:?version}
root=${2:-$(cd "$(dirname "$0")/../.." && pwd)}
chart="$root/deploy/helm/openkubes-console/Chart.yaml"

[[ $version =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]] \
  || { echo "release $version must be MAJOR.MINOR.PATCH without a suffix" >&2; exit 1; }
chart_version=$(awk '/^version:/ {print $2}' "$chart")
app_version=$(awk '/^appVersion:/ {gsub(/"/, "", $2); print $2}' "$chart")
package_version=$(node -p 'require(process.argv[1]).version' "$root/package.json")
[[ $chart_version == "$version" ]] || { echo "chart version $chart_version does not match release $version" >&2; exit 1; }
[[ $app_version == "$version" ]] || { echo "chart appVersion $app_version does not match release $version" >&2; exit 1; }
[[ $package_version == "$version" ]] || { echo "package.json version $package_version does not match release $version" >&2; exit 1; }
