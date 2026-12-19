# Local development environment

One orchestrator, `scripts/dev/okdev.sh`, driven by `make dev-*`. It has two modes:

| Mode | What runs | Use it for |
| --- | --- | --- |
| **Lightweight** (default) | PostgreSQL 16 container + host-process BFF in the existing `ok-local` profile, serving the built Console over HTTPS loopback | Day-to-day Console and BFF work with real PostgreSQL sessions and Local sign-in |
| **Kind** | The existing OK-258 qualification runners on a disposable kind cluster | End-to-end Get Kubeconfig qualification before a PR touching that path |

Lightweight mode uses the unchanged `ok-local` security profile described in
[OK-214 local identity](../security/ok214-local-identity.md). The orchestrator only
automates that procedure; it adds no bypass, prototype session or fixture login.

## Prerequisites

macOS with Docker Desktop, `openssl`, `curl`, `nc`, Python 3, pnpm and Node.js 22
(the CI version; Node 24 also works). Run `pnpm install --frozen-lockfile` once per worktree.
If the `node` on your `PATH` is broken, the orchestrator falls back to Homebrew
`node@22`/`node@24`, or set `OKDEV_NODE_BIN` to a Node `bin` directory.
Kind mode also needs `kind`, `kubectl` and the Playwright Chromium browser
(`pnpm exec playwright install chromium`).

## Lightweight mode

```sh
make dev-init     # once: local CA + loopback cert, named Bootstrap account, PostgreSQL, migrations
make dev-up       # start PostgreSQL, build the Console, start the BFF; prints the HTTPS URL
```

`dev-init` is attended. It prompts for the named Bootstrap password (15+ characters)
through `bff/cli/provisionLocalBootstrap.mjs`. That account can only initialize and
recover Local users. Then create your accounts through the running BFF:

```sh
make dev-admin ARGS="initialize dev-admin --admin boot-operator"
make dev-admin ARGS="create alice --admin dev-admin --console-reader"
make dev-restart  # exceptional Bootstrap access closes once the store is initialized
```

Open the printed origin (default `https://127.0.0.1:8787`) and sign in as `alice`.
The browser must trust the per-environment CA printed by `dev-up`. Import it into a
dedicated browser profile rather than your system keychain.

| Command | Effect |
| --- | --- |
| `make dev-up` | Starts PostgreSQL and the BFF; applies idempotent migrations 001–005, 012 and 014; rebuilds `dist/` unless `OKDEV_SKIP_BUILD=true` |
| `make dev-restart` | Stops the BFF, rebuilds and starts it again. Use after frontend or BFF changes |
| `make dev-down` | Stops the BFF and the PostgreSQL container. **The database volume and credentials are kept** |
| `make dev-status` / `dev-logs` | Show state and readiness / follow the BFF log |
| `make dev-config` | Show the resolved names, ports and paths |
| `make dev-reset` | **Destructive.** See below |

For fast UI iteration without a backend, `pnpm dev` (fixture data) still works as
before. Lightweight mode serves the production-shaped build because the `ok-local`
profile requires the browser origin to equal the BFF's HTTPS origin.

### What lightweight mode enforces

- Exceptional local access is `bootstrap` only until `ok_identity.state.initialized` is true, then `disabled`.
  For an attended recovery, run `OKDEV_RECOVERY=true make dev-restart`, follow the recovery
  steps in the OK-214 document, then `make dev-restart` again.
- The BFF connects as `okdev_runtime`: a non-superuser login with the least-privilege
  grants from the OK-214 document. Identity tables are owned by a separate `NOLOGIN` role.
- The BFF is started with a clean environment from a generated env file. That file
  contains only file paths. Keys, the pepper, the Bootstrap verifier and database
  passwords are generated locally into mode-0600 files in the state directory.
- PostgreSQL is published on `127.0.0.1` only and uses the documented
  disposable-loopback database exception. Never point this environment at a shared database.

## Parallel worktrees

Every resource is derived from `OKDEV_NAME`, which defaults to the worktree directory
name. Ports must be distinct. Put overrides in `.okdev.env` at the worktree root (gitignored).
Variables exported in the shell take precedence.

```sh
# .okdev.env
OKDEV_NAME=feature-x
OKDEV_PG_PORT=55433
OKDEV_BFF_PORT=8788
```

| Variable | Default |
| --- | --- |
| `OKDEV_NAME` | worktree directory name (lowercase, 1–20 characters) |
| `OKDEV_PG_PORT` / `OKDEV_BFF_PORT` | `55432` / `8787` |
| `OKDEV_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/ok-console-dev/$OKDEV_NAME` (outside the repository) |
| `OKDEV_PG_CONTAINER` / `OKDEV_PG_VOLUME` | `okdev-$OKDEV_NAME-pg` / `okdev-$OKDEV_NAME-pgdata` |
| `OKDEV_KIND_PREFIX` | `okdev-$OKDEV_NAME` (a random suffix is always appended) |
| `OKDEV_BOOTSTRAP_USER` | `boot-operator` |
| `OKDEV_ENVIRONMENT_ID` / `OKDEV_TENANT_ID` | `community-preview` / `platform` |

A taken port is reported before anything is created.

## Reset

`make dev-reset` deletes this environment's PostgreSQL container, volume, certificates,
keys and accounts. It requires the environment name as confirmation:

```sh
OKDEV_CONFIRM_RESET=feature-x make dev-reset
```

Reset only removes a container or volume labelled `io.openkubes.okdev=<name>` and a
state directory that contains this environment's marker file. It never touches kind
clusters, other worktrees' environments or anything it did not create.

## Kind mode: Get Kubeconfig qualification

```sh
OKDEV_PRODUCER_DIR=/path/to/openkubes/platform/console/observed-state-producer make dev-kind
```

This delegates to the existing runners in `scripts/ok258-lab/`:

- `OKDEV_KIND_RUNNER=kubernetes` (default) builds `ok-console:okdev-$OKDEV_NAME` with
  `bff`/`local-oidc` and runs `kubernetes.py`. The runner qualifies the in-cluster Console and
  delegated worker ([OK-258 Kubernetes DEV](ok258-kubernetes-dev.md)).
- `OKDEV_KIND_RUNNER=gateway` runs `run.py`. It qualifies the host-process Console and
  Local gateway ([Local access gateway](ok258-local-access-gateway.md)).

Both create a brand-new kind cluster named `$OKDEV_KIND_PREFIX-<random>` and their own
PostgreSQL. They enforce a 10-minute deadline, then remove everything they created and
fail if the Docker/kind baseline differs afterwards. Evidence is written to
`$OKDEV_EVIDENCE_DIR/<name>-<runner>-<UTC timestamp>`. The default is
`~/Engineering-Evidence/openkubes/ok-console-dev`, and the runners require
a location under `~/Engineering-Evidence`.

The baseline check covers all Docker containers and kind clusters on the machine.
Avoid starting, stopping or resetting other environments while a Kind run is in progress.
A running lightweight environment that stays up throughout is fine.
Kind mode is independent of lightweight mode and does not use its database or accounts.
