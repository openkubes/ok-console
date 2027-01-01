# Source from Bash in the reviewed ok-console checkout.
kc() { kubectl --kubeconfig "$CONSOLE_KUBECONFIG" --request-timeout=12s "$@"; }
kt() { kubectl --kubeconfig "$TARGET_KUBECONFIG" --request-timeout=12s "$@"; }
ht() { helm --kubeconfig "$TARGET_KUBECONFIG" "$@"; }

row() (
  set +x
  unset PGHOST
  export PGPORT
  kc -n "$CONSOLE_NS" get secret "$DB_SECRET" -o 'jsonpath={.data.url}' | base64 -d |
    node --input-type=module -e '
      import { readFileSync } from "node:fs"
      import { spawnSync } from "node:child_process"
      let login
      try {
        const url = new URL(readFileSync(0, "utf8").trim())
        if (!["postgres:", "postgresql:"].includes(url.protocol)) throw Error()
        login = { PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
          PGDATABASE: decodeURIComponent(url.pathname.slice(1)) }
        if (Object.values(login).some(value => !value)) throw Error()
      } catch { console.error("The Console database Secret has no usable url."); process.exit(1) }
      const result = spawnSync(process.execPath, ["scripts/enrollment-rotation/enrollment-row.mjs", ...process.argv.slice(1)],
        { env: { ...process.env, ...login }, stdio: ["ignore", "inherit", "inherit"] })
      process.exit(result.status ?? 1)
    ' -- "$@"
)

stop() { printf 'Stop: %s\n' "$*" >&2; return 1; }

save_rotation() (
  set +x
  local tmp
  tmp=$(mktemp "$WORK/.state.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  declare -p WORK CONSOLE_KUBECONFIG TARGET_KUBECONFIG CONSOLE_NS DB DB_SECRET PGPORT NS OBS CHART CHART_SHA256 \
    ENVIRONMENT TENANT ROUTE CLUSTER EXPECTED_UID INTENT OPERATOR CHANGE NEW_SECRET ID REV VERSION CHART_NAME IMAGE OLD_SECRET \
    OLD_UID > "$tmp" || return 1
  mv -f -- "$tmp" "$WORK/state.sh"
)

write_record() (
  local target=$1 tmp
  tmp=$(mktemp "$WORK/.record.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  cat > "$tmp" && test -s "$tmp" || return 1
  mv -f -- "$tmp" "$target"
)

prepare_rotation() {
  local metadata values installed secret
  [[ -d "$WORK" && ! -L "$WORK" && -z "$(ls -A -- "$WORK")" ]] || stop "Use a new, empty work directory." || return 1
  ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
  [[ "$(kt get namespace kube-system -o 'jsonpath={.metadata.uid}')" == "$EXPECTED_UID" ]] || stop "The target cluster UID differs." || return 1
  installed=$(helm_latest) || return 1
  [[ "$installed" =~ ^[1-9][0-9]*\ deployed$ ]] || stop "The latest Helm revision is not deployed." || return 1
  REV=${installed% *}
  metadata=$(ht get metadata "$OBS" -n "$NS" -o json) || return 1
  VERSION=$(jq -er '.version | strings | select(length > 0)' <<< "$metadata") || return 1
  CHART_NAME=$(jq -er '.chart | strings | select(length > 0)' <<< "$metadata") || return 1
  values=$(ht get values "$OBS" -n "$NS" --revision "$REV" -o json) || return 1
  OLD_SECRET=$(jq -er '.tls.existingSecret | strings | select(length > 0)' <<< "$values") || return 1
  IMAGE=$(jq -er '.image | strings | select(test("@sha256:[0-9a-f]{64}$"))' <<< "$values") || return 1
  NEW_SECRET="outbound-leaf-$(openssl rand -hex 12)" || return 1
  chart_ok || return 1
  helm_manifest "$REV" | write_record "$WORK/manifest-before.yaml" || return 1
  secret=$(secret_read "$OLD_SECRET") || return 1
  OLD_UID=$(printf '%s' "$secret" | jq -er '.metadata.uid | strings | select(length > 0)') || return 1
  printf '%s' "$secret" | secret_field tls.crt | write_record "$WORK/old.crt" || return 1
  printf '%s' "$secret" | secret_field client-ca.crt | write_record "$WORK/receiver-ca.crt" || return 1
  inspection | write_record "$WORK/inspect-before.json" || return 1
  at_baseline && old_secret && openssl x509 -in "$WORK/old.crt" -noout -checkend 600 > /dev/null &&
    pin_is "$WORK/old.crt" && save_rotation
}

secret_read() { kt -n "$NS" get secret "$1" -o json; }
secret_field() { jq -er --arg key "$1" '.data[$key] | strings | select(length > 0)' | base64 -d; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }

# Do not print or write the key. Parse the same Secret object for every check.
check_secret() (
  set +x
  local secret cert_key private_key ca actual
  secret=$(secret_read "$1") || return 1
  actual=$(printf '%s' "$secret" | secret_field tls.crt) || return 1
  [[ "$actual" == "$(<"$2")" ]] || stop "Secret $1 has a different certificate." || return 1
  printf '%s' "$secret" | jq -e --arg uid "$3" '.metadata.uid == $uid' > /dev/null || stop "Secret $1 was replaced." || return 1
  cert_key=$(openssl x509 -in "$2" -noout -pubkey) || return 1
  private_key=$(printf '%s' "$secret" | secret_field tls.key | openssl pkey -passin pass: -pubout 2>/dev/null) ||
    { stop "Secret $1 has no usable key."; return 1; }
  [[ "$cert_key" == "$private_key" ]] || stop "Secret $1 has a mismatched key." || return 1
  ca=$(printf '%s' "$secret" | secret_field client-ca.crt) || return 1
  [[ "$ca" == "$(<"$WORK/receiver-ca.crt")" ]] || stop "Secret $1 has different receiver trust." || return 1
  if [[ "$1" == "$NEW_SECRET" ]]; then printf '%s' "$secret" | jq -e '.immutable == true' > /dev/null; fi
)

new_secret() {
  local uid
  uid=$(cat "$WORK/new-secret-uid") && [[ -n "$uid" ]] || return 1
  check_secret "$NEW_SECRET" "$WORK/new.crt" "$uid"
}

stage_leaf() (
  set +x
  local found key uid
  found=$(kt -n "$NS" get secret "$NEW_SECRET" --ignore-not-found -o name) || return 1
  if [[ -n "$found" ]]; then
    # After a lost create response, the public leaf is still available to verify the immutable Secret.
    [[ -s "$WORK/new.crt" ]] || stop "The replacement Secret exists without a saved certificate." || return 1
  else
    [[ ! -e "$WORK/new-secret-uid" ]] || stop "The recorded replacement Secret disappeared." || return 1
    key=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -nodes -days 30 \
      -keyout /dev/stdout -out "$WORK/new.crt" -subj '/CN=OpenKubes Observer' \
      -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=clientAuth' \
      -addext 'keyUsage=critical,digitalSignature') || return 1
    printf '%s\n' "$key" |
      kt -n "$NS" create secret generic "$NEW_SECRET" --type=kubernetes.io/tls --from-file=tls.key=/dev/stdin \
        --from-file="tls.crt=$WORK/new.crt" --from-file="client-ca.crt=$WORK/receiver-ca.crt" --dry-run=client -o json |
      jq '.immutable = true' | kt -n "$NS" create -f - || return 1
  fi
  if [[ ! -e "$WORK/new-secret-uid" ]]; then
    uid=$(kt -n "$NS" get secret "$NEW_SECRET" -o 'jsonpath={.metadata.uid}') && [[ -n "$uid" ]] || return 1
    check_secret "$NEW_SECRET" "$WORK/new.crt" "$uid" || return 1
    printf '%s\n' "$uid" | write_record "$WORK/new-secret-uid" || return 1
  fi
  new_secret
)

inspection() {
  local observed
  observed=$(row inspect "${ID[@]}") || return 1
  jq -e --arg uid "$EXPECTED_UID" --arg intent "$INTENT" --arg name "$CLUSTER" '
    (.serverVersion | startswith("16.")) and .method == "Outbound" and .phase == "activated" and
    .uid == $uid and .intent == $intent and .clusterName == $name and
    (.peer | type == "string" and . != "none") and .pins == [.peer] and (.observedAt | type == "string")
  ' <<< "$observed" > /dev/null || stop "The active enrollment identity or pin changed." || return 1
  printf '%s\n' "$observed"
}

pin_is() {
  local inspected fingerprint
  inspected=$(inspection) && fingerprint=$(fp "$1") && [[ -n "$fingerprint" ]] || return 1
  jq -e --arg fp "$fingerprint" '.peer == $fp' <<< "$inspected" > /dev/null
}

running() {
  kt -n "$NS" get deployment "$OBS" -o json | jq -e --arg image "$IMAGE" --arg secret "$1" '
    any(.spec.template.spec.containers[]; .name == "producer" and .image == $image) and
    any(.spec.template.spec.volumes[]; .name == "tls" and
      (.secret.secretName == $secret or any(.projected.sources[]?; .secret.name == $secret)))' > /dev/null
}

helm_latest() {
  ht history "$OBS" -n "$NS" -o json | jq -er 'max_by(.revision) | "\(.revision) \(.status)"'
}

helm_manifest() { ht get manifest "$OBS" -n "$NS" --revision "$1"; }

helm_revision() {
  ht history "$OBS" -n "$NS" -o json | jq -e --argjson revision "$1" --arg chart "$CHART_NAME-$VERSION" --arg description "${2:-}" '
    any(.[]; .revision == $revision and .chart == $chart and ($description == "" or .description == $description))
  ' > /dev/null
}

helm_ours() {
  test -s "$WORK/manifest-expected.yaml" && helm_revision "$((REV + 1))" || return 1
  helm_manifest "$((REV + 1))" > "$WORK/manifest-ours.yaml" || return 1
  cmp -s "$WORK/manifest-expected.yaml" "$WORK/manifest-ours.yaml"
}

at_baseline() {
  local latest
  latest=$(helm_latest) || return 1
  case "$latest" in
    "$REV deployed") ;;
    "$((REV + 2)) deployed")
      [[ -f "$WORK/helm-rollback-attempted" && "$(<"$WORK/helm-rollback-attempted")" == "$REV" ]] && helm_ours &&
        helm_revision "$((REV + 2))" "Rollback to $REV" || return 1 ;;
    *) return 1 ;;
  esac
  helm_revision "${latest% *}" && helm_manifest "${latest% *}" > "$WORK/manifest-now.yaml" || return 1
  cmp -s "$WORK/manifest-before.yaml" "$WORK/manifest-now.yaml" && running "$OLD_SECRET"
}

rollout_ready() {
  running "$1" && kt -n "$NS" rollout status "deployment/$OBS" --timeout=90s && running "$1"
}

helm_ready() {
  [[ "$(helm_latest)" == "$((REV + 1)) deployed" ]] && helm_ours && new_secret && rollout_ready "$NEW_SECRET"
}

upgrade() {
  ht upgrade "$OBS" "$CHART" -n "$NS" --reuse-values --set-string "tls.existingSecret=$NEW_SECRET" \
    --no-hooks "$@"
}

chart_ok() {
  local metadata
  printf '%s  %s\n' "$CHART_SHA256" "$CHART" | sha256sum -c --status || return 1
  metadata=$(ht show chart "$CHART") || return 1
  node --input-type=module -e '
    import { readFileSync } from "node:fs"
    import yaml from "js-yaml"
    const chart = yaml.load(readFileSync(0, "utf8"))
    if (chart.name !== process.argv[1] || chart.version !== process.argv[2]) process.exit(1)
  ' "$CHART_NAME" "$VERSION" <<< "$metadata"
}

preview() {
  chart_ok && new_secret || return 1
  upgrade --dry-run=server --hide-secret -o json | jq -er '.manifest | strings | select(length > 0)' |
    write_record "$WORK/manifest-expected.yaml" || return 1
  # Normalize only the expected volume reference and pod-template checksum, then compare all manifests.
  node --input-type=module - "$WORK" "$NS" "$OBS" "$OLD_SECRET" "$NEW_SECRET" <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
const [work, namespace, deployment, oldSecret, newSecret] = process.argv.slice(2)
function normalized(file, expected) {
  const manifests = yaml.loadAll(readFileSync(`${work}/${file}`, 'utf8')).filter(Boolean)
  const matching = manifests.filter(value => value.kind === 'Deployment' && value.metadata.name === deployment &&
    (value.metadata.namespace ?? namespace) === namespace)
  assert.equal(matching.length, 1)
  const template = matching[0].spec.template
  const tls = template.spec.volumes.filter(volume => volume.name === 'tls')
  assert.equal(tls.length, 1)
  if (tls[0].secret) {
    assert.equal(tls[0].secret.secretName, expected)
    tls[0].secret.secretName = oldSecret
  } else {
    const sources = tls[0].projected.sources.filter(source => source.secret)
    assert.equal(sources.length, 1)
    assert.equal(sources[0].secret.name, expected)
    sources[0].secret.name = oldSecret
  }
  delete template.metadata.annotations?.['openkubes.io/settings']
  return manifests
}
try {
  assert.deepEqual(normalized('manifest-before.yaml', oldSecret), normalized('manifest-expected.yaml', newSecret))
} catch { console.error('Stop: rendered change exceeds the allowed TLS Secret name and settings checksum.'); process.exit(1) }
NODE
}

helm_forward() {
  [[ "$(helm_latest)" == "$REV deployed" ]] && at_baseline && pin_is "$WORK/old.crt" &&
    old_secret && preview && pin_is "$WORK/old.crt" && [[ "$(helm_latest)" == "$REV deployed" ]] &&
    upgrade --wait --timeout 90s && helm_ready
}

old_secret() {
  openssl x509 -in "$WORK/old.crt" -noout -checkend 0 > /dev/null &&
    check_secret "$OLD_SECRET" "$WORK/old.crt" "$OLD_UID"
}

helm_back() {
  local latest
  old_secret || return 1
  if ! pin_is "$WORK/old.crt" && ! pin_is "$WORK/new.crt"; then return 1; fi
  if ! at_baseline; then
    latest=$(helm_latest) || return 1
    case "$latest" in
      "$((REV + 1)) deployed"|"$((REV + 1)) failed"|"$((REV + 1)) pending-upgrade") ;;
      *) stop "Latest Helm revision is $latest."; return 1 ;;
    esac
    helm_ours && { running "$OLD_SECRET" || running "$NEW_SECRET"; } || return 1
    printf '%s\n' "$REV" | write_record "$WORK/helm-rollback-attempted" || return 1
    ht rollback "$OBS" "$REV" -n "$NS" --no-hooks --wait --timeout 90s || return 1
  fi
  at_baseline && rollout_ready "$OLD_SECRET"
}

repin_args() {
  local direction=$1 from to
  case "$direction" in
    forward) from=old; to=new; helm_ready || return 1 ;;
    rollback) from=new; to=old; at_baseline && old_secret && rollout_ready "$OLD_SECRET" || return 1 ;;
    *) stop "Expected forward or rollback."; return 1 ;;
  esac
  REPIN=("${ID[@]}" --uid "$EXPECTED_UID" --intent "$INTENT" --cluster-name "$CLUSTER" --operator "$OPERATOR"
    --change "$CHANGE" --direction "$direction" --from-cert "$WORK/$from.crt" --to-cert "$WORK/$to.crt")
}

plan_pin() {
  repin_args "$1" || return 1
  row repin-plan "${REPIN[@]}" | write_record "$WORK/$1-plan.json" || return 1
  cat "$WORK/$1-plan.json"
}

apply_pin() {
  local direction=$1 approved=$2 plan
  repin_args "$direction" || return 1
  plan=$(jq -er '.operationId' "$WORK/$direction-plan.json") || return 1
  [[ "$approved" == "$plan" ]] || stop "Supply the operation ID posted and approved on the change ticket." || return 1
  [[ ! -e "$WORK/$direction-attempted" ]] || stop "Resolve the earlier attempt with inspect before any retry." || return 1
  printf '%s\n' "$approved" | write_record "$WORK/$direction-attempted" || return 1
  row outbound-repin "${REPIN[@]}" --operation-id "$approved" | write_record "$WORK/$direction-outcome.json" || return 1
  cat "$WORK/$direction-outcome.json"
}

# Compare nanoseconds so PostgreSQL's fractional times are never rounded down.
wait_observation() {
  local direction=$1 target baseline observed before after fingerprint
  case "$direction" in forward) target=new ;; rollback|restore) target=old ;; *) return 1 ;; esac
  baseline=$2
  before=$(date -u -d "$baseline" +%s%N) && fingerprint=$(fp "$WORK/$target.crt") || return 1
  [[ -n "$fingerprint" && "$before" =~ ^[0-9]{19}$ ]] || return 1
  local deadline=$((SECONDS + ${OBS_WAIT_SECONDS:-120}))
  while :; do
    if observed=$(inspection); then
      jq -e --arg fp "$fingerprint" '.peer == $fp' <<< "$observed" > /dev/null || stop "The pin changed while waiting." || return 1
      after=$(date -u -d "$(jq -er '.observedAt' <<< "$observed")" +%s%N) || return 1
      if [[ "$after" > "$before" ]]; then printf '%s\n' "$observed"; return 0; fi
    fi
    (( SECONDS < deadline )) || stop "Timed out waiting for a newer accepted observation." || return 1
    sleep 3 || return 1
  done
}
