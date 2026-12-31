#!/usr/bin/env bash
# Local-first ok-console development environment. See docs/development/local-dev.md.
#
#   lightweight (default): host-process BFF in the existing `ok-local` profile
#     (HTTPS loopback, PostgreSQL sessions, Local identity) + a PostgreSQL 16 container
#     + two persistent kind clusters with real observations (scripts/dev/okdev-clusters.sh).
#   kind: delegates to the existing disposable OK-258 qualification runners.
#
# Every resource is named from OKDEV_NAME so parallel worktrees do not collide.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

# Per-worktree overrides: OKDEV_* lines in .okdev.env (gitignored). Exported values win.
if [ -f .okdev.env ]; then
  while IFS='=' read -r key value; do
    case "$key" in OKDEV_[A-Z_]*) [ -n "${!key+x}" ] || export "$key=$value" ;; esac
  done < <(grep -E '^OKDEV_[A-Z_]+=' .okdev.env)
fi

die() { echo "okdev: $*" >&2; exit 1; }
say() { echo "okdev: $*"; }

default_name=$(basename "$ROOT" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-' | cut -c1-20)
NAME=${OKDEV_NAME:-$default_name}
[[ $NAME =~ ^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$ ]] || die "OKDEV_NAME must be 1-20 lowercase letters, digits or '-'."

STATE_ROOT=${OKDEV_STATE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/ok-console-dev}
STATE=${OKDEV_STATE_DIR:-$STATE_ROOT/$NAME}
PG_PORT=${OKDEV_PG_PORT:-55432}
BFF_PORT=${OKDEV_BFF_PORT:-8787}
# kind (default): the two persistent local clusters. none: recorded fixture observations only, so a
# disposable second environment (for example a QA instance) never touches the clusters of another one.
CLUSTERS=${OKDEV_CLUSTERS:-kind}
PG_CONTAINER=${OKDEV_PG_CONTAINER:-okdev-$NAME-pg}
PG_VOLUME=${OKDEV_PG_VOLUME:-okdev-$NAME-pgdata}
KIND_PREFIX=${OKDEV_KIND_PREFIX:-okdev-$NAME}
BOOTSTRAP_USER=${OKDEV_BOOTSTRAP_USER:-boot-operator}
ENVIRONMENT_ID=${OKDEV_ENVIRONMENT_ID:-community-preview}
TENANT_ID=${OKDEV_TENANT_ID:-platform}
EVIDENCE_ROOT=${OKDEV_EVIDENCE_DIR:-$HOME/Engineering-Evidence/openkubes/ok-console-dev}
# Pinned to the CI PostgreSQL service image (.github/workflows/verify.yaml).
PG_IMAGE=postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685
LABEL=io.openkubes.okdev
ORIGIN=https://127.0.0.1:$BFF_PORT
MARKER=.okdev-state

for port in "$PG_PORT" "$BFF_PORT"; do
  [[ $port =~ ^[0-9]+$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die "Ports must be 1024-65535."
done
[ "$PG_PORT" != "$BFF_PORT" ] || die "OKDEV_PG_PORT and OKDEV_BFF_PORT must differ."
case "$CLUSTERS" in kind|none) ;; *) die "OKDEV_CLUSTERS must be kind or none." ;; esac

# Use a working Node (CI uses 22); Homebrew's unversioned node can break on upgrades.
resolve_node() {
  local candidate
  for candidate in "${OKDEV_NODE_BIN:-}" "$(dirname "$(command -v node 2>/dev/null || echo /nonexistent/node)")" \
                   /opt/homebrew/opt/node@22/bin /opt/homebrew/opt/node@24/bin; do
    [ -n "$candidate" ] && [ -x "$candidate/node" ] && "$candidate/node" --version >/dev/null 2>&1 && { echo "$candidate"; return; }
  done
  die "No working Node.js found; set OKDEV_NODE_BIN to a Node 22 bin directory."
}
NODE_BIN=$(resolve_node)
export PATH="$NODE_BIN:$PATH"

docker_pg() { docker exec -i "$PG_CONTAINER" "$@"; }
psql_admin() { docker exec -i -e PGOPTIONS=--client-min-messages=warning "$PG_CONTAINER" psql -XqAt -U postgres -d ok_console -v ON_ERROR_STOP=1 "$@"; }
port_busy() { nc -z 127.0.0.1 "$1" >/dev/null 2>&1; }
bff_pid() { [ -f "$STATE/bff.pid" ] && kill -0 "$(cat "$STATE/bff.pid")" 2>/dev/null && cat "$STATE/bff.pid"; }
pg_running() { [ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null)" = true ]; }

owned_container() { [ "$(docker inspect -f "{{index .Config.Labels \"$LABEL\"}}" "$PG_CONTAINER" 2>/dev/null)" = "$NAME" ]; }
owned_volume() { [ "$(docker volume inspect -f "{{index .Labels \"$LABEL\"}}" "$PG_VOLUME" 2>/dev/null)" = "$NAME" ]; }

# shellcheck source=scripts/dev/okdev-clusters.sh
. "$ROOT/scripts/dev/okdev-clusters.sh"

cmd_config() {
  cat <<EOF
name            $NAME
state dir       $STATE
console         $ORIGIN
postgres        127.0.0.1:$PG_PORT  container=$PG_CONTAINER volume=$PG_VOLUME
kind prefix     $KIND_PREFIX (disposable qualification)
clusters        $([ "$CLUSTERS" = none ] && echo "none (recorded fixture observations)" || echo "$MGMT (primary Producer 127.0.0.1:$PRODUCER_PORT), $WORKLOAD")
outbound        https://$RECEIVER_HOST:$OUTBOUND_PORT  gateway 127.0.0.1:$GATEWAY_PORT
node            $NODE_BIN/node ($(node --version))
evidence root   $EVIDENCE_ROOT
EOF
}

ensure_state() {
  umask 077
  if [ ! -d "$STATE" ]; then
    mkdir -p "$STATE"
    echo "$NAME" > "$STATE/$MARKER"
  fi
  [ "$(cat "$STATE/$MARKER" 2>/dev/null)" = "$NAME" ] || die "$STATE is not an okdev state directory for '$NAME'."
}

ensure_tls() {
  [ -f "$STATE/tls/server.pem" ] && return
  say "creating a local development CA and loopback certificate"
  mkdir -p "$STATE/tls"
  local d=$STATE/tls
  openssl req -x509 -new -nodes -newkey rsa:2048 -days 825 -subj "/CN=ok-console dev CA ($NAME)" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign \
    -keyout "$d/ca.key" -out "$d/ca.pem" 2>/dev/null
  printf '%s\n' basicConstraints=critical,CA:FALSE keyUsage=critical,digitalSignature,keyEncipherment \
    extendedKeyUsage=serverAuth subjectAltName=IP:127.0.0.1 subjectKeyIdentifier=hash authorityKeyIdentifier=keyid > "$d/server.ext"
  openssl req -new -nodes -newkey rsa:2048 -subj /CN=127.0.0.1 -keyout "$d/server.key" -out "$d/server.csr" 2>/dev/null
  openssl x509 -req -days 397 -in "$d/server.csr" -CA "$d/ca.pem" -CAkey "$d/ca.key" -CAcreateserial \
    -extfile "$d/server.ext" -out "$d/server.pem" 2>/dev/null
  rm -f "$d/server.csr"
}

ensure_identity() {
  [ -f "$STATE/identity/bootstrap.json" ] && return
  [ -t 0 ] || die "First-time setup is attended: run 'make dev-init' in a terminal."
  say "provisioning the named Bootstrap account '$BOOTSTRAP_USER' (choose a password of 15+ characters)"
  OK_CONSOLE_ENVIRONMENT_ID=$ENVIRONMENT_ID OK_CONSOLE_TENANT_ID=$TENANT_ID \
    node bff/cli/provisionLocalBootstrap.mjs "$STATE/identity" "$BOOTSTRAP_USER"
}

ensure_pg() {
  if ! docker inspect "$PG_CONTAINER" >/dev/null 2>&1; then
    port_busy "$PG_PORT" && die "Port $PG_PORT is in use; set OKDEV_PG_PORT."
    [ -f "$STATE/pg-superuser" ] || openssl rand -hex 24 > "$STATE/pg-superuser"
    printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_DB=ok_console\n' "$(cat "$STATE/pg-superuser")" > "$STATE/pg.env"
    docker volume inspect "$PG_VOLUME" >/dev/null 2>&1 || docker volume create --label "$LABEL=$NAME" "$PG_VOLUME" >/dev/null
    owned_volume || die "Volume $PG_VOLUME exists but is not labelled $LABEL=$NAME."
    say "creating PostgreSQL container $PG_CONTAINER"
    docker run -d --name "$PG_CONTAINER" --label "$LABEL=$NAME" --env-file "$STATE/pg.env" \
      -v "$PG_VOLUME:/var/lib/postgresql/data" -p "127.0.0.1:$PG_PORT:5432" "$PG_IMAGE" >/dev/null
  else
    owned_container || die "Container $PG_CONTAINER exists but is not labelled $LABEL=$NAME."
    pg_running || docker start "$PG_CONTAINER" >/dev/null
  fi
  for _ in $(seq 1 60); do
    # Wait for the final server, not the init-time server the entrypoint runs first.
    docker_pg pg_isready -q -h 127.0.0.1 -U postgres -d ok_console 2>/dev/null && psql_admin -c 'SELECT 1' >/dev/null 2>&1 && return
    sleep 1
  done
  die "PostgreSQL did not become ready; see 'docker logs $PG_CONTAINER'."
}

# Migrations are idempotent. Roles and grants follow docs/security/ok214-local-identity.md:
# a NOLOGIN identity owner and a non-owning runtime login with least privilege.
migrate() {
  local f
  for f in 001_console_sessions 002_oidc_transactions 003_local_access_throttle 004_local_access_audit 005_local_identity \
           006_cluster_enrollments 007_enrollment_authentication_method 008_outbound_enrollment 009_enrollment_lifecycle \
           010_pull_to_outbound 011_local_gateway 012_local_user_management 013_local_gateway_credentials 014_credential_lifetime_policy 015_credential_inventory 016_multiple_credentials 017_native_access 018_native_enrollment_lock 019_native_session_lock 020_native_credential_scope 021_local_mfa 022_access_assignments 023_native_binding_lock 024_final_access_model 025_issuer_custody 026_okai_provider 027_security_settings 028_setup_code 029_catalog_sources 030_native_local_binding 031_platform_settings 032_catalog_lifecycle 033_console_access 034_console_access_clusters 035_console_access_moved 036_native_access_identity_revocation 037_native_access_onboarding 038_directory_email_verification; do
    psql_admin < "bff/security/postgres/$f.sql" >/dev/null
  done
  [ -f "$STATE/pg-runtime" ] || openssl rand -hex 24 > "$STATE/pg-runtime"
  psql_admin -v pw="$(cat "$STATE/pg-runtime")" >/dev/null <<'SQL'
SELECT 'CREATE ROLE okdev_identity_owner NOLOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okdev_identity_owner')\gexec
SELECT 'CREATE ROLE okdev_runtime LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='okdev_runtime')\gexec
ALTER ROLE okdev_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
ALTER SCHEMA ok_identity OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.accounts OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.state OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.audit OWNER TO okdev_identity_owner;
ALTER TABLE ok_identity.login_throttle OWNER TO okdev_identity_owner;
GRANT USAGE ON SCHEMA ok_console, ok_identity TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.sessions, ok_console.oidc_transactions,
  ok_console.local_access_throttle, ok_identity.login_throttle TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_identity.accounts TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_identity.state TO okdev_runtime;
GRANT INSERT ON ok_identity.audit, ok_console.authentication_audit, ok_console.local_access_audit TO okdev_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console, ok_identity TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_console.local_credential_policy TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.security_settings TO okdev_runtime;
GRANT INSERT ON ok_console.security_settings_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.cluster_enrollments, ok_console.local_gateway_credentials TO okdev_runtime;
GRANT INSERT ON ok_console.cluster_deregistration_audit, ok_console.local_gateway_audit TO okdev_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okdev_runtime;
-- Direct access assignments (022): records are updated, never deleted; the audit is append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.access_assignments TO okdev_runtime;
GRANT INSERT ON ok_console.access_assignment_audit TO okdev_runtime;
GRANT INSERT ON ok_console.access_assignment_revocation_audit TO okdev_runtime;
-- Sealed issuer custody (025): the latest renewed issuer/writer token per cluster; replaced and deleted by the Console.
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.native_issuer_custody TO okdev_runtime;
-- UAM-3a onboarding (037): Console-managed profiles and onboarding requests; append-only audit. No DELETE.
GRANT SELECT, INSERT, UPDATE ON ok_console.native_cluster_profiles, ok_console.native_onboarding_requests TO okdev_runtime;
GRANT INSERT ON ok_console.native_onboarding_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.okai_provider TO okdev_runtime;
GRANT INSERT ON ok_console.okai_provider_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.catalog_sources TO okdev_runtime;
GRANT INSERT ON ok_console.catalog_sources_audit TO okdev_runtime;
GRANT SELECT, INSERT, UPDATE ON ok_console.platform_settings TO okdev_runtime;
GRANT INSERT ON ok_console.platform_settings_audit TO okdev_runtime;
-- App Catalog M2 (032): deployment records are updated, never deleted; operation events are append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.catalog_deployments TO okdev_runtime;
GRANT SELECT, INSERT ON ok_console.catalog_operation_events TO okdev_runtime;
-- UAM-1 Console access (033): directory entries and grants are updated, never deleted; the audit is append-only.
GRANT SELECT, INSERT, UPDATE ON ok_console.federated_users, ok_console.console_access_grants, ok_console.console_access_options TO okdev_runtime;
GRANT INSERT ON ok_console.console_access_audit TO okdev_runtime;
GRANT SELECT, UPDATE ON ok_console.console_access_fence TO okdev_runtime;
GRANT USAGE ON SEQUENCE ok_console.console_access_audit_id_seq TO okdev_runtime;
-- The runtime already may lock enrollments here; owning the definer function grants it nothing more than it has.
ALTER FUNCTION ok_console.native_lock_enrollment(text, uuid, uuid, text, text, text) OWNER TO okdev_runtime;
ALTER FUNCTION ok_console.native_lock_session(text) OWNER TO okdev_runtime;
ALTER FUNCTION ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text) OWNER TO okdev_runtime;
SQL
  printf 'postgresql://okdev_runtime:%s@127.0.0.1:%s/ok_console\n' "$(cat "$STATE/pg-runtime")" "$PG_PORT" > "$STATE/database-url"
}

# Bootstrap is exposed only until the store is initialized (per the ok-local procedure).
# OKDEV_RECOVERY=true re-opens it with the recovery switch for an attended recovery.
write_env() {
  local access=disabled recovery=false
  [ "$(psql_admin -c 'SELECT initialized FROM ok_identity.state')" = t ] || access=bootstrap
  if [ "${OKDEV_RECOVERY:-false}" = true ]; then access=bootstrap; recovery=true; fi
  cat > "$STATE/ok-local.env" <<EOF
# Generated by scripts/dev/okdev.sh on each 'up'. Paths only; no secret values.
NODE_ENV=development
OK_CONSOLE_PROFILE=ok-local
OK_CONSOLE_LOCAL_IDENTITY_ENABLED=true
OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED=$recovery
OK_CONSOLE_BFF_HOST=127.0.0.1
OK_CONSOLE_BFF_PORT=$BFF_PORT
OK_CONSOLE_ORIGIN=$ORIGIN
OK_CONSOLE_LOCAL_TLS_CERT_FILE=$STATE/tls/server.pem
OK_CONSOLE_LOCAL_TLS_KEY_FILE=$STATE/tls/server.key
OK_CONSOLE_LOCAL_TLS_CA_FILE=$STATE/tls/ca.pem
OK_CONSOLE_SESSION_STORE_MODE=postgres
OK_CONSOLE_DEV_PROTOTYPE_ENABLED=false
OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION=false
OK_CONSOLE_ENVIRONMENT_ID=$ENVIRONMENT_ID
OK_CONSOLE_TENANT_ID=$TENANT_ID
OK_CONSOLE_AUTHORIZATION_REVISION=local-mapping-1
OK_CONSOLE_SESSION_EPOCH=okdev-$NAME
OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID=local-key-1
OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE=$STATE/identity/keys.json
OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE=$STATE/identity/pepper
OK_CONSOLE_POSTGRES_URL_FILE=$STATE/database-url
OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK=true
OK_CONSOLE_OIDC_ENABLED=false
OK_CONSOLE_LOCAL_ACCESS_MODE=$access
OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE=$STATE/identity/bootstrap.json
# Live observations only (no fixture data): primary catalogue from $MGMT, Outbound registrations.
$(if [ "$CLUSTERS" = none ]; then echo OK_CONSOLE_OBSERVED_STATE_MODE=fixture; else cluster_env; fi)
EOF
  say "exceptional local access: $access"
}

cmd_init() {
  command -v docker >/dev/null || die "docker is required."
  # Migrations replay only while no BFF (an audit writer) runs.
  [ -z "$(bff_pid || true)" ] || die "BFF is running (pid $(bff_pid)); run 'make dev-down' first."
  # Fail on a taken port before the attended prompt, not after it.
  if ! docker inspect "$PG_CONTAINER" >/dev/null 2>&1 && port_busy "$PG_PORT"; then die "Port $PG_PORT is in use; set OKDEV_PG_PORT."; fi
  ensure_state; ensure_tls; ensure_identity; ensure_pg; migrate
  say "initialized '$NAME'. Next: make dev-up"
}

cmd_up() {
  [ -f "$STATE/identity/bootstrap.json" ] || die "Not initialized; run 'make dev-init' first."
  # Checked before migrate: migrations replay only while no BFF (an audit writer) runs.
  if [ -n "$(bff_pid || true)" ]; then say "BFF already running (pid $(bff_pid)); use 'make dev-restart' to reload."; return; fi
  ensure_state; ensure_pg; migrate
  if [ "$CLUSTERS" = kind ]; then ensure_clusters; write_enrollment; configure_gateway; configure_native; fi
  write_env
  port_busy "$BFF_PORT" && die "Port $BFF_PORT is in use; set OKDEV_BFF_PORT."
  if [ "${OKDEV_SKIP_BUILD:-false}" != true ]; then
    say "building the Console (bff data mode, local auth mode)"
    VITE_CONSOLE_DATA_MODE=bff VITE_CONSOLE_AUTH_MODE=local pnpm -s build >> "$STATE/build.log" 2>&1 ||
      die "build failed; see $STATE/build.log"
  fi
  # Clean environment: Node's --env-file does not override inherited variables.
  set -m
  env -i PATH="$PATH" HOME="$HOME" node --env-file="$STATE/ok-local.env" bff/server.mjs >> "$STATE/bff.log" 2>&1 &
  echo $! > "$STATE/bff.pid"
  set +m
  local code
  for _ in $(seq 1 60); do
    kill -0 "$(cat "$STATE/bff.pid")" 2>/dev/null || die "BFF exited; see $STATE/bff.log"
    code=$(curl -s -o /dev/null -w '%{http_code}' --cacert "$STATE/tls/ca.pem" "$ORIGIN/health/ready" || true)
    [ "$code" = 204 ] && { say "ready: $ORIGIN  (trust $STATE/tls/ca.pem in your browser)"; return; }
    sleep 0.5
  done
  die "BFF did not become ready; see $STATE/bff.log"
}

stop_bff() {
  local pid
  pid=$(bff_pid || true)
  [ -n "$pid" ] || { rm -f "$STATE/bff.pid"; return; }
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
  kill -0 "$pid" 2>/dev/null && kill -KILL -- "-$pid" 2>/dev/null || true
  rm -f "$STATE/bff.pid"
  say "BFF stopped"
}

cmd_down() {
  [ -d "$STATE" ] && stop_bff
  if owned_container && pg_running; then docker stop "$PG_CONTAINER" >/dev/null; say "PostgreSQL stopped (data kept in volume $PG_VOLUME)"; fi
}

cmd_status() {
  cmd_config
  local pid; pid=$(bff_pid || true)
  if [ -n "$pid" ]; then echo "bff             running (pid $pid)"; else echo "bff             stopped"; fi
  if owned_container; then echo "postgres        $(docker inspect -f '{{.State.Status}}' "$PG_CONTAINER")"; else echo "postgres        absent"; fi
  if owned_volume; then echo "volume          present"; else echo "volume          absent"; fi
  [ "$CLUSTERS" = none ] || cluster_status
  if [ -n "$pid" ]; then
    echo "ready           $(curl -s -o /dev/null -w '%{http_code}' --cacert "$STATE/tls/ca.pem" "$ORIGIN/health/ready" || echo unreachable)"
  fi
}

cmd_logs() { tail -n "${OKDEV_LOG_LINES:-100}" -f "$STATE/bff.log"; }

# Attended account administration through the BFF (bff/cli/localIdentity.mjs). Prompts for passwords.
cmd_admin() {
  [ -n "$(bff_pid || true)" ] || die "Start the environment first: make dev-up"
  OK_CONSOLE_ORIGIN=$ORIGIN OK_CONSOLE_LOCAL_TLS_CA_FILE=$STATE/tls/ca.pem node bff/cli/localIdentity.mjs "$@"
}

# Destructive, limited to this environment's labelled container/volume and marked state directory.
cmd_reset() {
  [ "${OKDEV_CONFIRM_RESET:-}" = "$NAME" ] ||
    die "reset deletes the '$NAME' database volume, kind clusters, credentials and certificates. Re-run with OKDEV_CONFIRM_RESET=$NAME."
  [ -d "$STATE" ] && stop_bff
  [ -d "$KDIR" ] && reset_clusters
  if docker inspect "$PG_CONTAINER" >/dev/null 2>&1; then
    owned_container || die "Refusing: $PG_CONTAINER is not labelled $LABEL=$NAME."
    docker rm -f "$PG_CONTAINER" >/dev/null
  fi
  if docker volume inspect "$PG_VOLUME" >/dev/null 2>&1; then
    owned_volume || die "Refusing: $PG_VOLUME is not labelled $LABEL=$NAME."
    docker volume rm "$PG_VOLUME" >/dev/null
  fi
  if [ -d "$STATE" ]; then
    [ "$(cat "$STATE/$MARKER" 2>/dev/null)" = "$NAME" ] || die "Refusing: $STATE has no okdev marker for '$NAME'."
    rm -rf "$STATE"
  fi
  say "reset '$NAME' (container, volume, clusters and state removed)"
}

# Full Get Kubeconfig qualification on a disposable kind cluster, using the existing runners.
cmd_kind() {
  local runner=${OKDEV_KIND_RUNNER:-kubernetes} producer=${OKDEV_PRODUCER_DIR:-} evidence image
  [ -n "$producer" ] && [ -f "$producer/app.py" ] ||
    die "Set OKDEV_PRODUCER_DIR to the openkubes platform/console/observed-state-producer checkout."
  for f in workload_inventory.py virtual_machine_inventory.py; do
    [ -f "$producer/$f" ] || die "$producer lacks $f; update the openkubes checkout."
  done
  case "$EVIDENCE_ROOT" in "$HOME/Engineering-Evidence/"*) ;; *) die "OKDEV_EVIDENCE_DIR must be under ~/Engineering-Evidence." ;; esac
  evidence=$EVIDENCE_ROOT/$NAME-$runner-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$evidence"
  export OK258_LAB_NAME_PREFIX=$KIND_PREFIX
  say "evidence: $evidence"
  case "$runner" in
    kubernetes)
      image=ok-console:okdev-$NAME
      docker build --build-arg VITE_CONSOLE_DATA_MODE=bff --build-arg VITE_CONSOLE_AUTH_MODE=local-oidc -t "$image" .
      python3 scripts/ok258-lab/kubernetes.py "$producer" "$evidence" "$image" ;;
    gateway)
      python3 scripts/ok258-lab/run.py "$producer" "$evidence" ;;
    *) die "OKDEV_KIND_RUNNER must be kubernetes or gateway." ;;
  esac
}

case "${1:-}" in
  config) cmd_config ;;
  init) cmd_init ;;
  up) cmd_up ;;
  down) cmd_down ;;
  restart) [ -d "$STATE" ] && stop_bff; cmd_up ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  admin) shift; cmd_admin "$@" ;;
  env) cmd_env ;;
  reset) cmd_reset ;;
  kind) cmd_kind ;;
  *) die "usage: okdev.sh config|init|up|down|restart|status|logs|admin ARGS|env|reset|kind" ;;
esac
