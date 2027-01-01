#!/usr/bin/env bash
# OK-296 qualification with the real Helm binary against the real, public v1.5.0 chart on ghcr.io.
# Branch-only (qualify/ok-296-installer-registry); not part of the installer.
#
#   registry-qualify.sh              credential scenarios in disposable HOMEs (macOS and Linux)
#   registry-qualify.sh --real-home  the operator's own HOME, Docker config and keychain, read-only (local macOS)
#
# docker, kind and kubectl are stubs; helm is a wrapper that runs the real "helm pull" for "helm install", with the
# environment the installer gives it. Each scenario runs the merged 1.5.0 installer (baseline, 324188ae) and the
# corrected installer. Gate: the corrected installer pulls the chart with the release digest in every scenario, never
# asks a credential helper, leaves the user's files unchanged and removes its temporary files. The baseline results
# are recorded as the reproduction.
set -uo pipefail
VERSION=1.5.0
CHART_DIGEST=sha256:a84218a216f387a9fe44fa600edbe9db59df44b9becd8bc27c75adf7af320be6
here=$(cd "$(dirname "$0")" && pwd)
FIXED=$here/../../ok-console.sh
BASELINE=$here/baseline-ok-console.sh
EVIDENCE=${EVIDENCE:-$PWD/evidence}; mkdir -p "$EVIDENCE"
REAL_HELM=$(command -v helm) || { echo "helm not found"; exit 2; }
OS=$(uname -s)
case "$OS" in Darwin) PLATFORM_HELPER=osxkeychain ;; *) PLATFORM_HELPER=secretservice ;; esac
fails=0
pass() { echo "PASS $*" | tee -a "$EVIDENCE/summary.txt"; }
fail() { echo "FAIL $*" | tee -a "$EVIDENCE/summary.txt"; fails=$((fails + 1)); }
note() { echo "NOTE $*" | tee -a "$EVIDENCE/summary.txt"; }
sum() { for f in "$@"; do [ -e "$f" ] && shasum -a 256 "$f"; done 2>/dev/null | awk '{print $1}' | tr '\n' ' '; }
# shellcheck disable=SC2034 # used in the scenario snippets
STALE_AUTH=$(printf 'ok296-stale:rejected-token' | base64)

{ echo "os: $OS $(uname -m)"; echo "helm: $("$REAL_HELM" version --short)"; echo "platform default helper: docker-credential-$PLATFORM_HELPER"
  echo "pass (binary) on PATH: $(type -P pass || echo none)"; echo "fixed sha256: $(sum "$FIXED")"; echo "baseline sha256: $(sum "$BASELINE")"; } | tee "$EVIDENCE/environment.txt"

# make_env DIR: stubs (docker kind kubectl), the helm wrapper and a fake credential helper that hands out a rejected
# ghcr.io login and logs each call.
make_env() {
  local h=$1; mkdir -p "$h/stub" "$h/fake" "$h/tmp" "$h/pulls" "$h/helm-config" "$h/helm-cache" "$h/helm-data"
  cat > "$h/stub/docker" <<'S'
#!/bin/sh
exit 0
S
  cat > "$h/stub/kind" <<'S'
#!/bin/sh
exit 0
S
  cat > "$h/stub/kubectl" <<'S'
#!/bin/sh
case "$*" in *"get storageclass"*) echo "standard (default) rancher.io/local-path" ;; esac
exit 0
S
  cat > "$h/stub/helm" <<S
#!/bin/sh
echo "helm \$1 DOCKER_CONFIG=\${DOCKER_CONFIG-unset} HELM_REGISTRY_CONFIG=\${HELM_REGISTRY_CONFIG-unset}" >> "$h/helm-env"
case "\$1" in
  list) echo '[]' ;;
  install) d=\$(mktemp -d "$h/pulls/p.XXXXXX"); "$REAL_HELM" pull "\$3" --version "\$5" -d "\$d" > "$h/pull.out" 2>&1; rc=\$?
           cat "$h/pull.out" >&2; exit \$rc ;;
  *) exec "$REAL_HELM" "\$@" ;;
esac
S
  for n in stale "$PLATFORM_HELPER"; do
    cat > "$h/fake/docker-credential-$n" <<S
#!/bin/sh
read -r server
echo "\$1 \$server" >> "$h/helper-calls"
case "\$1" in get) printf '{"ServerURL":"%s","Username":"ok296-stale","Secret":"rejected-token"}\n' "\$server" ;; esac
S
  done
  chmod +x "$h"/stub/* "$h"/fake/*
}

# scenario NAME SETUP: SETUP is a shell snippet run with $h set, before both installers.
scenario() {
  local name=$1 setup=$2 script label h out rc helperpath files before after
  for label in baseline fixed; do
    script=$BASELINE; [ "$label" = fixed ] && script=$FIXED
    h=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ok296.XXXXXX"); make_env "$h"
    helperpath=""; extra=()
    eval "$setup"
    files=("$h/.docker/config.json" "$h/helm-config/registry/config.json" "$h/custom-docker/config.json")
    before=$(sum "${files[@]}")
    out=$(env -i HOME="$h" TMPDIR="$h/tmp" PATH="$h/stub:${helperpath:+$helperpath:}/usr/bin:/bin" \
      HELM_CONFIG_HOME="$h/helm-config" HELM_CACHE_HOME="$h/helm-cache" HELM_DATA_HOME="$h/helm-data" ${extra[@]+"${extra[@]}"} \
      perl -e 'alarm 180; exec @ARGV' sh "$script" --cluster ok296 2>&1); rc=$?
    after=$(sum "${files[@]}")
    printf '%s\n' "$out" > "$EVIDENCE/$name-$label.log"; cat "$h/helm-env" "$h/helper-calls" 2>/dev/null >> "$EVIDENCE/$name-$label.log"
    digest=$(awk '/^Digest:/ {print $2}' "$h/pull.out" 2>/dev/null)
    calls=$(grep -c . "$h/helper-calls" 2>/dev/null || echo 0)
    denied=$(grep -ciE '403|denied|unauthorized' "$h/pull.out" 2>/dev/null || echo 0)
    if [ "$label" = fixed ]; then
      { [ "$rc" -eq 0 ] && [ "$digest" = "$CHART_DIGEST" ]; } && pass "$name: fixed installer pulls chart $VERSION with the release digest" || fail "$name: fixed installer (rc=$rc digest=${digest:-none})"
      [ "$calls" -eq 0 ] && pass "$name: fixed installer never asks a credential helper" || fail "$name: fixed installer asked a credential helper $calls times"
      [ "$before" = "$after" ] && pass "$name: user registry files unchanged" || fail "$name: user registry files changed"
      [ -z "$(ls -A "$h/tmp")" ] && pass "$name: temporary config removed" || fail "$name: temporary files left in TMPDIR"
    else
      if [ "$rc" -eq 0 ]; then note "$name: baseline installer succeeds (helper calls: $calls)"
      elif [ "$denied" -gt 0 ]; then note "$name: baseline installer REPRODUCES the defect: rc=$rc, registry refusal in output: $denied, helper calls: $calls"
      else fail "$name: baseline installer failed without a registry refusal (harness problem, see $name-baseline.log)"; fi
    fi
    rm -rf "$h"
  done
}

if [ "${1-}" = --real-home ]; then
  # Read-only use of the operator's own credentials: HOME, Docker config, Helm config and keychain are used as they
  # are; only stubs are added. Their checksums are compared before and after.
  for label in baseline fixed; do
    script=$BASELINE; [ "$label" = fixed ] && script=$FIXED
    h=$(mktemp -d "${TMPDIR:-/tmp}/ok296.XXXXXX"); make_env "$h"
    files=("$HOME/.docker/config.json" "$HOME/Library/Preferences/helm/registry/config.json" "$HOME/.config/helm/registry/config.json")
    before=$(sum "${files[@]}")
    out=$(env TMPDIR="$h/tmp" HELM_CACHE_HOME="$h/helm-cache" PATH="$h/stub:$PATH" perl -e 'alarm 180; exec @ARGV' sh "$script" --cluster ok296-qualify-no-cluster 2>&1); rc=$?
    after=$(sum "${files[@]}")
    printf '%s\n' "$out" | sed "s#$HOME#~#g" > "$EVIDENCE/real-home-$label.log"; sed "s#$HOME#~#g" "$h/helm-env" >> "$EVIDENCE/real-home-$label.log"
    digest=$(awk '/^Digest:/ {print $2}' "$h/pull.out" 2>/dev/null)
    if [ "$label" = fixed ]; then
      { [ "$rc" -eq 0 ] && [ "$digest" = "$CHART_DIGEST" ]; } && pass "real-home: fixed installer pulls chart $VERSION with the release digest" || fail "real-home: fixed installer (rc=$rc)"
      [ -z "$(ls -A "$h/tmp")" ] && pass "real-home: temporary config removed" || fail "real-home: temporary files left"
    else
      [ "$rc" -ne 0 ] && note "real-home: baseline installer REPRODUCES the defect: $(grep -oE '403[^"]{0,20}' "$h/pull.out" | head -1)" || note "real-home: baseline succeeds"
    fi
    [ "$before" = "$after" ] && pass "real-home ($label): own Docker and Helm registry files unchanged" || fail "real-home ($label): own files changed"
    rm -rf "$h"
  done
else
  scenario clean ':'
  scenario docker-login-rejected 'mkdir -p "$h/.docker"; printf "{\"auths\":{\"ghcr.io\":{\"auth\":\"%s\"}},\"currentContext\":\"default\"}\n" "$STALE_AUTH" > "$h/.docker/config.json"'
  scenario helm-login-rejected 'mkdir -p "$h/helm-config/registry"; printf "{\"auths\":{\"ghcr.io\":{\"auth\":\"%s\"}}}\n" "$STALE_AUTH" > "$h/helm-config/registry/config.json"'
  scenario docker-credsStore-helper 'mkdir -p "$h/.docker"; printf "{\"credsStore\":\"stale\"}\n" > "$h/.docker/config.json"; helperpath=$h/fake'
  scenario docker-credHelpers-ghcr 'mkdir -p "$h/.docker"; printf "{\"credHelpers\":{\"ghcr.io\":\"stale\"}}\n" > "$h/.docker/config.json"; helperpath=$h/fake'
  scenario platform-keychain-fallback 'helperpath=$h/fake'
  scenario own-DOCKER_CONFIG-rejected 'mkdir -p "$h/custom-docker"; printf "{\"auths\":{\"ghcr.io\":{\"auth\":\"%s\"}}}\n" "$STALE_AUTH" > "$h/custom-docker/config.json"; extra=(DOCKER_CONFIG="$h/custom-docker")'
fi
echo "registry qualification: $(grep -c ^PASS "$EVIDENCE/summary.txt") passed, $fails failed" | tee -a "$EVIDENCE/summary.txt"
[ "$fails" -eq 0 ]
