// UAM-3a (ADR-052 §16.3, decision D3): the reviewable script a cluster owner runs with their own kubectl context. It
// applies the access setup (inline below, exactly what the Console verifies), creates one-hour tokens for the issuer and
// the writer, and submits them with the single-use code. Plain POSIX sh with kubectl, curl and base64; tokens go through
// a private temporary directory (never command-line arguments) that is removed on exit. The Console never receives the
// owner's credential.

// Single-quoted shell literal (the values are validated, but quoting never depends on that).
const sh = value => `'${String(value).replaceAll("'", `'"'"'`)}'`
// For comments: one line of plain characters (independent qualification m7).
const plain = value => String(value).replace(/[^A-Za-z0-9._:-]/g, '_')

/**
 * `origin`: the Console's external HTTPS origin; `code`: the single-use code (shown once); `cluster`: { name, uid };
 * `audience`, `expiresAt` (ISO), `superAdmin` (owner switch), `accessSetup`: the access-setup documents.
 */
export function onboardingScript({ origin, code, cluster, audience, expiresAt, superAdmin = false, kind = 'Setup', accessSetup }) {
  if (accessSetup.includes('\nOPENKUBES_ACCESS_SETUP\n')) throw new Error('Unexpected access-setup content.')
  const name = plain(cluster.name)
  return `#!/bin/sh
# OpenKubes Native Access ${kind === 'Renew' ? 'renewal' : 'onboarding'} for cluster ${name}
#
# Review this script before running it. It runs with YOUR current kubectl context and credential, which never leave
# this machine. It:
#   1. checks that the context points at cluster ${name} (kube-system UID ${plain(cluster.uid)});
#   2. checks that the API server accepts the token audience ${audience};
#   3. applies the OpenKubes access setup below (namespaces openkubes-system and openkubes-access, the Console issuer
#      and writer, the Viewer and Editor presets and the admission guards)${superAdmin ? ',\n#      including full administration for the Console\'s Super Admins (cluster-admin bound to openkubes-access/ok-super-admin)' : ',\n#      and removes full administration for the Console\'s Super Admins if it was set up before (the binding openkubes-super-admin\n#      and the ServiceAccount openkubes-access/ok-super-admin, which ends its kubeconfigs)'};
#   4. creates one-hour tokens for the issuer and the writer and submits them to the Console with a single-use code.
# A Super Admin then reviews and approves the submission in the Console. The code expires at ${expiresAt}.
#
# Overrides (environment): API_SERVER (the API server URL the Console reaches, default: the current context's),
# API_CA_FILE (a PEM file with the API server's CA, default: kube-public/kube-root-ca.crt), CONSOLE_CA_FILE (a PEM file
# to trust the Console's HTTPS certificate when it comes from a private CA).
set -eu
umask 077

CONSOLE=${sh(origin)}
CLUSTER=${sh(cluster.name)}
EXPECTED_UID=${sh(cluster.uid)}
AUDIENCE=${sh(audience)}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM
printf 'Authorization: Bearer %s\n' ${sh(code)} > "$WORK/header"

uid=$(kubectl get namespace kube-system -o jsonpath='{.metadata.uid}')
if [ "$uid" != "$EXPECTED_UID" ]; then
  echo "This kubectl context is not cluster $CLUSTER: kube-system UID $uid, expected $EXPECTED_UID." >&2
  exit 1
fi

# The API server's accepted audiences: a short token for kube-public/default (which holds no grants) carries them.
kubectl -n kube-public create token default --duration=10m > "$WORK/probe"
payload=$(cut -d. -f2 < "$WORK/probe" | tr '_-' '/+')
case $(( \${#payload} % 4 )) in 2) payload="$payload==" ;; 3) payload="$payload=" ;; esac
claims=$(printf '%s' "$payload" | base64 -d 2>/dev/null || printf '%s' "$payload" | base64 -D)
# Only the aud claim counts: the default audience usually equals the issuer (iss) string.
aud=$(printf '%s' "$claims" | sed -n 's/.*"aud":\\[\\([^]]*\\)\\].*/\\1/p')
[ -n "$aud" ] || aud=$(printf '%s' "$claims" | sed -n 's/.*"aud":\\("[^"]*"\\).*/\\1/p')
case "$aud" in
  *"\\"$AUDIENCE\\""*) ;;
  *) echo "The API server does not accept the audience $AUDIENCE. Its token claims: $claims" >&2
     echo "Start the onboarding again in the Console with the API server's audience (aud: $aud)." >&2
     exit 1 ;;
esac

kubectl apply -f - <<'OPENKUBES_ACCESS_SETUP'
${accessSetup.trimEnd()}
OPENKUBES_ACCESS_SETUP
${superAdmin ? '' : `# Full administration is off for this cluster: remove it if an earlier setup granted it.
kubectl delete clusterrolebinding openkubes-super-admin --ignore-not-found
kubectl -n openkubes-access delete serviceaccount ok-super-admin --ignore-not-found
`}
ISSUER_UID=$(kubectl -n openkubes-system get serviceaccount console-issuer -o jsonpath='{.metadata.uid}')
WRITER_UID=$(kubectl -n openkubes-system get serviceaccount console-writer -o jsonpath='{.metadata.uid}')
# The API server picks up changed admission policies within seconds: retry token creation briefly.
token() {
  n=0
  until kubectl -n openkubes-system create token "$1" --audience "$AUDIENCE" --duration=1h > "$WORK/$2" 2> "$WORK/error"; do
    n=$((n + 1))
    if [ "$n" -ge 15 ]; then cat "$WORK/error" >&2; exit 1; fi
    sleep 2
  done
}
${superAdmin ? `SUPER_ADMIN_UID=$(kubectl -n openkubes-access get serviceaccount ok-super-admin -o jsonpath='{.metadata.uid}')\n` : 'SUPER_ADMIN_UID=\n'}token console-issuer issuer
token console-writer writer
API_SERVER=\${API_SERVER:-$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')}
if [ -n "\${API_CA_FILE:-}" ]; then cp "$API_CA_FILE" "$WORK/ca"; else
  kubectl -n kube-public get configmap kube-root-ca.crt -o jsonpath='{.data.ca\\.crt}' > "$WORK/ca"; fi

echo "Submitting to $CONSOLE: API server $API_SERVER, issuer $ISSUER_UID, writer $WRITER_UID."
status=$(curl -sS \${CONSOLE_CA_FILE:+--cacert "$CONSOLE_CA_FILE"} -o "$WORK/response" -w '%{http_code}' \\
  -X POST "$CONSOLE/api/console/v0/native-access/onboarding/submit" \\
  -H @"$WORK/header" \\
  --data-urlencode "issuerToken@$WORK/issuer" --data-urlencode "writerToken@$WORK/writer" \\
  --data-urlencode "issuerUid=$ISSUER_UID" --data-urlencode "writerUid=$WRITER_UID" --data-urlencode "superAdminUid=$SUPER_ADMIN_UID" \\
  --data-urlencode "apiServer=$API_SERVER" --data-urlencode "apiCa@$WORK/ca" --data-urlencode "audience=$AUDIENCE")
if [ "$status" != 202 ]; then
  echo "The Console did not accept the submission (HTTP $status): $(cat "$WORK/response")" >&2
  echo "A refused or expired code is used up: ask a Super Admin to start the onboarding again." >&2
  exit 1
fi
echo "Submitted. A Super Admin must now review and approve it in the Console (Users → Cluster access)."
`
}
