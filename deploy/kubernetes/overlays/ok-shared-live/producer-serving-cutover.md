# ok-shared Helm observer: migrate to managed serving TLS

This procedure is for Helm release `openkubes-observer` in `openkubes-console`. It does not change the legacy `observed-state-producer` Deployment or its credentials. The overlay renders the new cert-manager resources, but **do not apply the full overlay**: it is not the owner of the live Helm Deployment or of the Console's primary trust ConfigMap. Only the two new Certificate files, the dedicated public client CA ConfigMap, and the existing pin key are changed here. Execute write steps only in an approved DEV window.

## Prepare and dry-run

Use the approved ok-shared kubeconfig for both `kubectl` and `helm` in one shell. Check the selected context and identity before making changes. `CHART_DIR` must point to `platform/console/observed-state-producer/chart` from the reviewed OpenKubes chart revision containing `tls.clientCaConfigMap`.

```bash
set -Eeuo pipefail
umask 077
NS=openkubes-console
OBS=openkubes-observer
DNS=openkubes-observer.openkubes-console.svc
PIN=ok223-shared-primary-pin
CLIENT_CA=ok-observer-client-ca
OVERLAY=deploy/kubernetes/overlays/ok-shared-live
WORK=$(mktemp -d)
: "${CHART_DIR:?Set CHART_DIR to the reviewed OpenKubes chart directory}"

kubectl config current-context
helm get metadata "$OBS" -n "$NS"
ROLLBACK_REV=$(helm history "$OBS" -n "$NS" -o json | jq -er '[.[] | select(.status == "deployed")]|if length == 1 then .[0].revision else error("expected one deployed revision") end')
LIVE_IMAGE=$(kubectl -n "$NS" get deployment "$OBS" -o jsonpath='{.spec.template.spec.containers[?(@.name=="producer")].image}')
LIVE_SECRET=$(kubectl -n "$NS" get deployment "$OBS" -o jsonpath='{.spec.template.spec.volumes[?(@.name=="tls")].secret.secretName}')
test -n "$LIVE_SECRET"
helm get values "$OBS" -n "$NS" -o json | jq -e --arg image "$LIVE_IMAGE" --arg old "$LIVE_SECRET" '
  .image == $image and .tls.existingSecret == $old and .outbound == null'
kubectl -n "$NS" get configmap "$PIN" -o json | jq -e '(.data | keys) == ["server.pem"] and (.binaryData == null)' >/dev/null
kubectl -n "$NS" get configmap "$PIN" -o json --show-managed-fields | jq '[.metadata.managedFields[]? | .manager]'
kubectl -n "$NS" get deployment ok-console -o json | jq -e --arg pin "$PIN" --arg dns "$DNS" '
  (.spec.template.spec.containers[] | select(.name == "console")) as $console |
  any($console.env[]; .name == "OK_CONSOLE_OBSERVED_STATE_URL" and (.value | startswith("https://" + $dns + ":8443/"))) and
  any($console.env[]; .name == "OK_CONSOLE_OBSERVED_STATE_CA_FILE" and .value == "/run/config/ok-console/ok223-primary/server.pem") and
  any($console.volumeMounts[]; .name == "ok223-primary-trust" and .mountPath == "/run/config/ok-console/ok223-primary" and .readOnly == true and (has("subPath") or has("subPathExpr") | not)) and
  any(.spec.template.spec.volumes[]; .name == "ok223-primary-trust" and .configMap.name == $pin)'

read_pin() { kubectl -n "$NS" get configmap "$PIN" -o json | jq -ej '.data["server.pem"] | select(length > 0)'; }
read_pin > "$WORK/old-leaf.pem"
openssl x509 -in "$WORK/old-leaf.pem" -noout -fingerprint -sha256 -enddate -checkend 0
kubectl -n "$NS" get configmap ok223-console-enrollment-lifecycle-rc43 -o json | jq -ej '.data["shared-client-ca.pem"] | select(length > 0)' > "$WORK/client-ca.crt"
openssl x509 -in "$WORK/client-ca.crt" -noout -fingerprint -sha256 -subject -enddate
# The new client CA must be exactly the bundle the running Producer trusts now:
# read only the public client-ca.crt field of the live Secret, never the key.
bundle_fps() (  # accept only complete, plain CERTIFICATE PEM blocks
  local dir f fps encoded
  dir=$(mktemp -d "$WORK/split.XXXXXX") || return 1
  trap 'rm -r -- "$dir"' EXIT
  LC_ALL=C awk -v d="$dir" '
    { sub(/\r$/, "") }
    !inside && /^[ \t]*$/ { next }
    !inside && /^-----BEGIN CERTIFICATE-----$/ {
      stem = d "/" ++count; inside = 1; body = 0
      print > (stem ".pem"); next
    }
    inside && /^[A-Za-z0-9+\/]+=?=?$/ {
      print > (stem ".pem"); printf "%s", $0 > (stem ".b64"); body = 1; next
    }
    inside && body && /^-----END CERTIFICATE-----$/ {
      print > (stem ".pem"); close(stem ".pem"); close(stem ".b64")
      inside = 0; next
    }
    { bad = 1; exit 1 }
    END { if (bad || inside || !count) exit 1 }
  ' "$1" || return 1
  fps=$(for f in "$dir"/*.pem; do
    openssl x509 -in "$f" -outform DER -out "$dir/cert.der" || exit 1
    encoded=$(openssl base64 -A -in "$dir/cert.der") || exit 1
    # Reject payload OpenSSL did not consume, not just extra text outside a block.
    [ "$encoded" = "$(< "${f%.pem}.b64")" ] || exit 1
    openssl x509 -inform DER -in "$dir/cert.der" -noout -fingerprint -sha256 || exit 1
  done) || return 1
  printf '%s\n' "$fps" | LC_ALL=C sort
)
kubectl -n "$NS" get secret "$LIVE_SECRET" -o jsonpath='{.data.client-ca\.crt}' | base64 -d > "$WORK/live-client-ca.crt"
LIVE_CLIENT_FPS=$(bundle_fps "$WORK/live-client-ca.crt")
NEW_CLIENT_FPS=$(bundle_fps "$WORK/client-ca.crt")
test -n "$LIVE_CLIENT_FPS"
test "$LIVE_CLIENT_FPS" = "$NEW_CLIENT_FPS"

helm package "$CHART_DIR" --destination "$WORK"
CHART=$(find "$WORK" -maxdepth 1 -name 'openkubes-observed-state-producer-*.tgz')
test -f "$CHART"
helm show chart "$CHART"
sha256sum "$CHART" > "$WORK/chart.sha256"
helm get manifest "$OBS" -n "$NS" > "$WORK/before.yaml"
UPGRADE=(upgrade "$OBS" "$CHART" -n "$NS" --reuse-values
  --set-string tls.existingSecret=openkubes-observer-serving-tls
  --set-string "tls.clientCaConfigMap=$CLIENT_CA")
helm "${UPGRADE[@]}" --dry-run=server --hide-secret > "$WORK/dry-run.txt"
awk '/^MANIFEST:/{manifest=1;next} /^NOTES:/{manifest=0} manifest' "$WORK/dry-run.txt" > "$WORK/candidate.yaml"
test -s "$WORK/candidate.yaml"
diff -u "$WORK/before.yaml" "$WORK/candidate.yaml" || test "$?" -eq 1

kubectl -n "$NS" apply --server-side --dry-run=server --field-manager=ok-observer-serving \
  -f "$OVERLAY/producer-serving-ca.yaml" -f "$OVERLAY/producer-serving-certificate.yaml"
```

- Record the approved source revision and the package SHA-256. Installed Helm metadata identifies the chart name/version and revision; it does not establish the archive URL or SHA-256. Use the candidate archive packaged above from the reviewed `0.6.0` source. The `0.6.0` release archive will not be available until the change is merged and tagged; do not substitute an older published archive.
- At preflight, the existing release reported `0.4.0`; the candidate chart source reports `0.6.0`. Review the dry-run diff before continuing. `--reuse-values` does not apply the newer chart defaults for `clusterRole` and `vmInventory`; the templates supply the defaults (`workload`, empty), and the offline render comparison shows no change from them. For this cutover, only the TLS volume source, the corresponding settings checksum and non-functional serialization differences are expected. Stop on any image, Service, RBAC, network, env, additional mount or other behavioral drift; qualify it separately or use a reviewed build that carries the same change on the prior chart. Keep the running image pinned as verified by `helm get values`.
- The client CA is read from the existing **public** ConfigMap; it is not copied from an old TLS Secret or taken from the serving Issuer. The preflight stops unless its certificate set equals the `client-ca.crt` the running Producer trusts. The pin must have only `server.pem` (asserted above), must be owned by the existing operator, and must match the leaf currently served by the observer. Stop if any ownership or volume shape differs.
To inspect the served leaf without exporting Console credentials, start
`kubectl -n openkubes-console port-forward svc/openkubes-observer 18443:8443`
in a separate terminal. The credentialless probe may be rejected after the
server sends its leaf; require the leaf fingerprint independently:

```bash
fingerprint() { openssl x509 -in "$1" -noout -fingerprint -sha256; }
probe_leaf() {
  timeout 15 openssl s_client -connect 127.0.0.1:18443 -servername "$DNS" -showcerts \
    </dev/null > "$WORK/handshake.txt" 2> "$WORK/handshake.err" || :
  openssl x509 -in "$WORK/handshake.txt" -out "$WORK/served-leaf.pem"
  test "$(fingerprint "$WORK/served-leaf.pem")" = "$(fingerprint "$1")"
}
probe_leaf "$WORK/old-leaf.pem"
```

Stop the port-forward after measurements and reconnect after the Producer rollout
so the tunnel cannot point to the old Pod. The signed-in check, not this public
probe, proves mTLS.

## Phase 1 — overlap trust, then switch the Helm Producer

```bash
kubectl -n "$NS" apply --server-side --field-manager=ok-observer-serving \
  -f "$OVERLAY/producer-serving-ca.yaml" -f "$OVERLAY/producer-serving-certificate.yaml"
kubectl -n "$NS" wait --for=condition=Ready issuer/ok-observer-serving-selfsigned --timeout=180s
kubectl -n "$NS" wait --for=condition=Ready certificate/ok-observer-serving-ca --timeout=180s
kubectl -n "$NS" wait --for=condition=Ready issuer/ok-observer-serving --timeout=180s
kubectl -n "$NS" wait --for=condition=Ready certificate/openkubes-observer-serving --timeout=180s

# Read only public certificate fields; do not dump Secret objects or private keys.
kubectl -n "$NS" get secret ok-observer-serving-ca -o jsonpath='{.data.tls\.crt}' | base64 -d > "$WORK/serving-ca.pem"
kubectl -n "$NS" get secret openkubes-observer-serving-tls -o jsonpath='{.data.tls\.crt}' | base64 -d > "$WORK/managed-leaf.pem"
openssl verify -check_ss_sig -CAfile "$WORK/serving-ca.pem" "$WORK/serving-ca.pem"
openssl verify -purpose sslserver -verify_hostname "$DNS" -CAfile "$WORK/serving-ca.pem" "$WORK/managed-leaf.pem"
openssl x509 -in "$WORK/managed-leaf.pem" -noout -ext subjectAltName -fingerprint -sha256 -enddate

kubectl -n "$NS" create configmap "$CLIENT_CA" --from-file=client-ca.crt="$WORK/client-ca.crt" --dry-run=client -o yaml |
  kubectl -n "$NS" apply --server-side --dry-run=server --field-manager=ok-observer-serving -f -
kubectl -n "$NS" create configmap "$CLIENT_CA" --from-file=client-ca.crt="$WORK/client-ca.crt" --dry-run=client -o yaml |
  kubectl -n "$NS" apply --server-side --field-manager=ok-observer-serving -f -
kubectl -n "$NS" get configmap "$CLIENT_CA" -o json | jq -ej '.data["client-ca.crt"]' | cmp - "$WORK/client-ca.crt"

{ cat "$WORK/old-leaf.pem"; printf '\n'; cat "$WORK/serving-ca.pem"; } > "$WORK/overlap.pem"
update_pin() {
  jq -n --rawfile before "$1" --rawfile after "$2" '[
    {op:"test", path:"/data/server.pem", value:$before},
    {op:"replace", path:"/data/server.pem", value:$after}
  ]' > "$WORK/pin-patch.json"
  kubectl -n "$NS" patch configmap "$PIN" --type=json --patch-file "$WORK/pin-patch.json" --dry-run=server
  kubectl -n "$NS" patch configmap "$PIN" --type=json --patch-file "$WORK/pin-patch.json"
  read_pin | cmp - "$2"
}
update_pin "$WORK/old-leaf.pem" "$WORK/overlap.pem"
```

Stop if certificate verification fails or the SAN is not exactly the Service DNS name. Before upgrading Helm, wait until each ready Console Pod has the new bundle. Compare `sha256sum "$WORK/overlap.pem"` with this read-only command, using each Pod's name from `kubectl -n "$NS" get pods`:

```bash
kubectl -n "$NS" exec "$CONSOLE_POD" -c console -- node -e 'const fs=require("node:fs"), c=require("node:crypto"); console.log(c.createHash("sha256").update(fs.readFileSync(process.env.OK_CONSOLE_OBSERVED_STATE_CA_FILE)).digest("hex"))'
```

Kubelet projection can take a few minutes. Once mounted, allow the configured Console TLS reload interval (30 s by default) before triggering a fresh signed-in cluster overview read; verify the primary source is Current and a fresh `GET /api/console-observed-state/v0alpha2` returned 200 in the observer logs. Stop if the old leaf no longer works. No Console restart is needed when reload is deployed.

```bash
sha256sum -c "$WORK/chart.sha256"
T_SWITCH=$(date -u +%FT%TZ)
helm "${UPGRADE[@]}" --atomic --wait --timeout 300s
kubectl -n "$NS" rollout status deployment/"$OBS" --timeout=180s
kubectl -n "$NS" get deployment "$OBS" -o json | jq -e --arg image "$LIVE_IMAGE" --arg cm "$CLIENT_CA" '
  any(.spec.template.spec.containers[]; .name == "producer" and .image == $image and
    any(.volumeMounts[]; .name == "tls" and .mountPath == "/var/run/producer-tls" and .readOnly == true and (has("subPath") or has("subPathExpr") | not))) and
  any(.spec.template.spec.volumes[]; .name == "tls" and .projected.defaultMode == 288 and .projected.sources == [
    {secret:{name:"openkubes-observer-serving-tls",items:[{key:"tls.crt",path:"tls.crt"},{key:"tls.key",path:"tls.key"}]}},
    {configMap:{name:$cm,items:[{key:"client-ca.crt",path:"client-ca.crt"}]}}
  ])'
# After a fresh signed-in query:
kubectl -n "$NS" logs deployment/"$OBS" --since-time="$T_SWITCH" --timestamps | grep -F 'v0alpha2 200'
```

Reopen the port-forward and run `probe_leaf "$WORK/managed-leaf.pem"`, then
`openssl verify -purpose sslserver -verify_hostname "$DNS" -CAfile "$WORK/serving-ca.pem" "$WORK/served-leaf.pem"`.
Require fresh signed-in observations and rollout readiness before removing the old trust. Subsequent Helm changes must retain both TLS values; do not run a legacy enrollment upgrade without preserving the serving configuration.

## Phase 2 — dedicated CA only

```bash
update_pin "$WORK/overlap.pem" "$WORK/serving-ca.pem"
T_CA_ONLY=$(date -u +%FT%TZ)
```

Read back the pin and compare each mounted SHA as above, using `serving-ca.pem`. Allow the reload interval, then load a fresh signed-in overview and require the primary source Current and a fresh `v0alpha2 200` after `$T_CA_ONLY`. Confirm the new leaf serial/fingerprint and hostname remain valid for this CA. Keep the old Secret and evidence until the rollback window closes. Automatic **leaf** renewal updates the projected Secret and needs no pin or Helm change. CA replacement is separate: cert-manager does not synchronize the Console's trust ConfigMap or immediately reissue all leaves on CA Secret rotation. After the year-4 CA renewal, re-pin the renewed CA certificate before the old one expires at year 5. Plan a two-CA overlap before changing the CA key. Limit namespace Secret reads and authority to request certs from this issuer; either grants trust over the Producer endpoint, not Console client identity.

## Rollback

- Before switching Helm, restore the original pin if necessary: `update_pin "$WORK/overlap.pem" "$WORK/old-leaf.pem"` and verify the mounted hash and a fresh observation.
- After switching Helm but before removing overlap, keep that bundle in place. Check the old leaf is still valid (`openssl x509 -in "$WORK/old-leaf.pem" -checkend 600 -noout`) and the old release Secret still exists. Run `helm rollback "$OBS" "$ROLLBACK_REV" -n "$NS" --wait --timeout 300s`; verify readiness, the old served fingerprint and a new successful observation before optionally restoring the old-only pin.
- After removing overlap, **restore it first** using `update_pin "$WORK/serving-ca.pem" "$WORK/overlap.pem"`. Verify all Console mounts and allow reload before the Helm rollback. If only the trim failed and the managed observer is healthy, stop at restored overlap. If the old leaf is expired or unavailable, do not roll back to it; keep the managed issuer/Secret and recover forward.

Retain approved fingerprints, non-secret render receipts and the package hash. Do not delete the dedicated CA or managed serving Secret during rollback.
