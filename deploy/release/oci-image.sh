#!/usr/bin/env bash
# Console release image pipeline. publish-release.yaml, qualify-release-pipeline.yaml and local qualification run these
# same commands, so the image that passes the vulnerability gate is the image that is published, byte for byte.
#
#   oci-image.sh layouts <oci-archive.tar> <work-dir>
#       Unpack a multi-platform build (docker buildx type=oci), verify every blob against its digest and write one scan
#       layout per platform (<work-dir>/amd64, <work-dir>/arm64) that points at that platform's manifest. Prints
#       digest=<index digest>, amd64=<manifest digest>, arm64=<manifest digest>.
#   oci-image.sh push <work-dir> <repository>:<tag> <index-digest>
#       Publish exactly that index with all its manifests, digests preserved, and verify what the registry serves.
#   oci-image.sh promote <repository> <index-digest> <tag>...
#       Point further tags at the published index without changing it, and verify each tag.
#   oci-image.sh digest <reference>
#       Print the digest of the manifest a reference resolves to, or nothing when it does not exist.
#   oci-image.sh db-age <trivy-db-metadata.json> <max-hours>
#       Refuse a vulnerability database older than max-hours. Prints db_updated=<UpdatedAt>.
#
# OKC_REGISTRY_INSECURE=1 (local and hosted qualification against a job-local registry only) uses plain HTTP.
set -Eeuo pipefail

die() { echo "oci-image: $*" >&2; exit 1; }
insecure() { [[ ${OKC_REGISTRY_INSECURE:-} == 1 ]]; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi; }
digest_re='^sha256:[0-9a-f]{64}$'

# Prints the manifest digest of a reference, nothing when the registry has no such manifest; any other failure
# (authentication, network, registry error) stops the pipeline instead of being read as "absent".
remote_digest() {
  local ref=$1 raw err status
  raw=$(mktemp); err=$(mktemp)
  set +e
  skopeo inspect --raw $(insecure && echo --tls-verify=false) "docker://$ref" >"$raw" 2>"$err"
  status=$?
  set -e
  if [[ $status != 0 ]]; then
    if grep -qE 'manifest unknown|name unknown' "$err"; then rm -f "$raw" "$err"; return 0; fi
    cat "$err" >&2; rm -f "$raw" "$err"; die "cannot read $ref"
  fi
  # The digest of the exact bytes the registry serves (no shell variable, which would drop trailing newlines).
  printf 'sha256:%s\n' "$(sha256 < "$raw")"; rm -f "$raw" "$err"
}

cmd_layouts() {
  local archive=${1:?oci archive} work=${2:?work dir}
  [[ -s $archive ]] || die "$archive is missing or empty"
  rm -rf "$work"; mkdir -p "$work/oci"
  tar -xf "$archive" -C "$work/oci"
  python3 - "$work" <<'PY'
import hashlib, json, os, sys
work = sys.argv[1]; oci = os.path.join(work, 'oci')
INDEX = {'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'}
MANIFEST = {'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'}
def fail(message): sys.exit(f'oci-image: {message}')
def blob(descriptor):
    algorithm, value = descriptor['digest'].split(':', 1)
    if algorithm != 'sha256' or len(value) != 64: fail(f'unsupported digest {descriptor["digest"]}')
    path = os.path.join(oci, 'blobs', 'sha256', value)
    if not os.path.isfile(path): fail(f'blob {descriptor["digest"]} is missing')
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
    if h.hexdigest() != value: fail(f'blob {descriptor["digest"]} does not match its digest')
    if 'size' in descriptor and os.path.getsize(path) != descriptor['size']: fail(f'blob {descriptor["digest"]} has the wrong size')
    return path
layout = json.load(open(os.path.join(oci, 'oci-layout')))
if layout.get('imageLayoutVersion') != '1.0.0': fail('not an OCI image layout')
top = json.load(open(os.path.join(oci, 'index.json')))
if len(top.get('manifests', [])) != 1 or top['manifests'][0].get('mediaType') not in INDEX:
    fail('the archive must hold exactly one multi-platform image index')
root = top['manifests'][0]
index = json.load(open(blob(root)))
found = {}
for descriptor in index.get('manifests', []):
    platform = descriptor.get('platform', {})
    if descriptor.get('mediaType') not in MANIFEST: fail(f'unexpected entry {descriptor.get("mediaType")} in the index')
    arch = platform.get('architecture')
    if platform.get('os') != 'linux' or arch not in ('amd64', 'arm64') or platform.get('variant') or arch in found:
        fail(f'unexpected platform {platform} in the index')
    manifest = json.load(open(blob(descriptor)))
    config = json.load(open(blob(manifest['config'])))
    if config.get('architecture') != arch or config.get('os') != 'linux': fail(f'{arch} manifest carries a {config.get("os")}/{config.get("architecture")} configuration')
    for layer in manifest.get('layers', []): blob(layer)
    found[arch] = descriptor
if sorted(found) != ['amd64', 'arm64']: fail(f'the index must hold linux/amd64 and linux/arm64, found {sorted(found)}')
for arch, descriptor in found.items():
    target = os.path.join(work, arch); os.makedirs(target)
    json.dump({'imageLayoutVersion': '1.0.0'}, open(os.path.join(target, 'oci-layout'), 'w'))
    json.dump({'schemaVersion': 2, 'manifests': [descriptor]}, open(os.path.join(target, 'index.json'), 'w'))
    os.symlink(os.path.join('..', 'oci', 'blobs'), os.path.join(target, 'blobs'))
print(f'digest={root["digest"]}')
for arch in ('amd64', 'arm64'): print(f'{arch}={found[arch]["digest"]}')
PY
}

cmd_push() {
  local work=${1:?work dir} ref=${2:?repository:tag} digest=${3:?index digest}
  [[ $digest =~ $digest_re ]] || die "index digest must be sha256:<64 hex>"
  [[ -f $work/oci/index.json ]] || die "$work/oci is not an unpacked layout (run layouts first)"
  [[ ${ref##*/} == *:* ]] || die "push needs repository:tag, not $ref"
  skopeo copy --all --preserve-digests $(insecure && echo --dest-tls-verify=false) "oci:$work/oci" "docker://$ref"
  # Verified by digest: the repository must now serve the scanned index. (A development build of the same commit may
  # move the sha- tag at any time; the chart and the release tags use the digest, never this tag.)
  local served; served=$(remote_digest "${ref%:*}@$digest")
  [[ $served == "$digest" ]] || die "${ref%:*} serves ${served:-nothing} for $digest, not the scanned index"
  echo "published $ref = $digest"
}

cmd_promote() {
  local repository=${1:?repository} digest=${2:?index digest}; shift 2
  [[ $digest =~ $digest_re ]] || die "index digest must be sha256:<64 hex>"
  [[ $# -gt 0 ]] || die "name at least one tag"
  [[ $(remote_digest "$repository@$digest") == "$digest" ]] || die "$repository@$digest is not published"
  local tag served
  for tag in "$@"; do
    skopeo copy --all --preserve-digests $(insecure && echo --src-tls-verify=false --dest-tls-verify=false) \
      "docker://$repository@$digest" "docker://$repository:$tag"
    served=$(remote_digest "$repository:$tag")
    [[ $served == "$digest" ]] || die "$repository:$tag serves ${served:-nothing}, not $digest"
    echo "tagged $repository:$tag = $digest"
  done
}

cmd_db_age() {
  local metadata=${1:?trivy db metadata.json} max=${2:?max hours}
  [[ -s $metadata ]] || die "no vulnerability database metadata at $metadata"
  python3 - "$metadata" "$max" <<'PY'
import datetime, json, re, sys
updated = json.load(open(sys.argv[1]))['UpdatedAt']
stamp = datetime.datetime.fromisoformat(re.sub(r'(\.\d{6})\d+', r'\1', updated).replace('Z', '+00:00'))
age = (datetime.datetime.now(datetime.timezone.utc) - stamp).total_seconds() / 3600
if age > float(sys.argv[2]): sys.exit(f'oci-image: the vulnerability database is {age:.1f} h old (updated {updated}); at most {sys.argv[2]} h is accepted')
print(f'db_updated={updated}')
PY
}

case "${1:-}" in
  layouts) shift; cmd_layouts "$@" ;;
  push) shift; cmd_push "$@" ;;
  promote) shift; cmd_promote "$@" ;;
  digest) shift; remote_digest "${1:?reference}" ;;
  db-age) shift; cmd_db_age "$@" ;;
  *) echo "usage: oci-image.sh layouts|push|promote|digest|db-age ..." >&2; exit 64 ;;
esac
