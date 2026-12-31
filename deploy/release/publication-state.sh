#!/usr/bin/env bash
# Reads what a Console release has already published and prints the state publish-release.yaml acts on:
#
#   publication-state.sh <version>
#     state=fresh         nothing under the release tags and no chart: build, scan, publish (a candidate tag
#                         sha-<commit> left by an interrupted run is overwritten; it is not a release tag)
#     state=resume        the chart is published and pins an image this workflow signed for this tag, but the image
#                         release tags are incomplete: finish signing, attesting and tagging without rebuilding
#     state=published     chart and both image release tags point at the same image, signed for this tag: refuse
#     state=inconsistent  anything else, for example a release tag without a chart or an unsigned image: refuse and
#                         clean up by hand (deploy/release/README.md)
#     digest=<image index digest> and chart_digest=<chart manifest digest> when known.
#
# Environment: IMAGE_NAME, CHART_REPOSITORY, CHART_NAME, SIGNER_IDENTITY (the keyless certificate identity of the
# release workflow for this tag); OKC_REGISTRY_INSECURE=1 only for a job-local qualification registry.
set -Eeuo pipefail

version=${1:?version}
: "${IMAGE_NAME:?}" "${CHART_REPOSITORY:?}" "${CHART_NAME:?}" "${SIGNER_IDENTITY:?}"
here=$(cd "$(dirname "$0")" && pwd)
digest() { "$here/oci-image.sh" digest "$1"; }
say() { echo "publication-state: $*" >&2; }
# True when the reference carries a signature of this workflow for this tag (and, with SIGNER_SHA, this commit); false
# only when cosign finds no such signature. Any other failure (registry, transparency log, network) stops the script
# instead of turning a valid partial publication into "inconsistent".
signed() {
  local out status
  set +e
  out=$(cosign verify --certificate-identity "$SIGNER_IDENTITY" \
    --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
    ${SIGNER_SHA:+--certificate-github-workflow-sha "$SIGNER_SHA"} \
    $([[ ${OKC_REGISTRY_INSECURE:-} == 1 ]] && echo --allow-insecure-registry --allow-http-registry) \
    "$1" 2>&1)
  status=$?
  set -e
  [[ $status == 0 ]] && return 0
  grep -qiE 'no signatures found|no matching signatures' <<<"$out" && return 1
  printf '%s\n' "$out" | tail -5 >&2
  say "cannot verify the signatures of $1"; exit 2
}
result() { echo "state=$1"; [[ -n ${2:-} ]] && echo "digest=$2"; [[ -n ${3:-} ]] && echo "chart_digest=$3"; exit 0; }

image_version=$(digest "$IMAGE_NAME:$version")
image_tag=$(digest "$IMAGE_NAME:console-v$version")
chart=$(digest "$CHART_REPOSITORY/$CHART_NAME:$version")

if [[ -z $chart ]]; then
  if [[ -z $image_version && -z $image_tag ]]; then say "no release tag and no chart: a fresh publication"; result fresh; fi
  say "an image release tag exists without a chart (${image_version:-none} / ${image_tag:-none})"
  result inconsistent "${image_version:-$image_tag}"
fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
helm pull "oci://$CHART_REPOSITORY/$CHART_NAME" --version "$version" -d "$work" \
  $([[ ${OKC_REGISTRY_INSECURE:-} == 1 ]] && echo --plain-http) >/dev/null
pinned=$(helm show values "$work/$CHART_NAME-$version.tgz" | awk '
  /^[^ #]/ { in_image = ($0 ~ /^image:/) }
  in_image && /^  digest:/ { gsub(/"/, "", $2); print $2; exit }')
[[ $pinned =~ ^sha256:[0-9a-f]{64}$ ]] || { say "chart $version pins no image digest"; result inconsistent "" "$chart"; }
signed "$IMAGE_NAME@$pinned" || { say "chart $version pins $pinned, which carries no signature of this workflow"; result inconsistent "$pinned" "$chart"; }
for served in "$image_version" "$image_tag"; do
  [[ -z $served || $served == "$pinned" ]] || { say "a release tag serves $served, but the chart pins $pinned"; result inconsistent "$pinned" "$chart"; }
done
if [[ $image_version == "$pinned" && $image_tag == "$pinned" ]] && signed "$CHART_REPOSITORY/$CHART_NAME@$chart"; then
  say "chart and both image release tags point at the signed image $pinned"; result published "$pinned" "$chart"
fi
say "the chart pins the signed image $pinned; signing, attestation or release tags are incomplete"
result resume "$pinned" "$chart"
