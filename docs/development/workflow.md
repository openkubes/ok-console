# Development workflow

One application, one `main` branch, one workflow. The local Console is the same build
as the ok-shared DEV Console (`VITE_CONSOLE_DATA_MODE=bff`). Only the runtime profile
differs: `ok-local` with Local sign-in locally, and the canonical profile with OIDC,
Local sign-in and the Outbound receiver on ok-shared. There is no separate local UI.
A live Console shows only what works: features without a backend integration or a configured
source are hidden, and genuine failures, stale observations and registered clusters with
missing observations stay visible. Hidden in live mode: the demo capability catalogue,
Developer Workspaces, AI Agents, the simulated cluster shell, change proposals, global
search, notifications and disabled lifecycle placeholders. The Console has no Create Cluster:
provisioning and infrastructure lifecycle belong to OK CLI and declarative GitOps workflows. The
Console registers and manages existing clusters; Register Existing Cluster is the onboarding entry. Capabilities
appears once its source reports data; in v0.1.5 Virtual Machines is always offered and explains its own state
(empty, denied, unavailable); Console v1.2.4 (F06) is planned to add a Super Admin setting, off by default. An explicit demo build shows the prototypes with
`VITE_CONSOLE_PREVIEW_CONTENT=true` (the e2e suite builds this way); fixture mode
(`pnpm dev`) always shows them.

## Onboarding: the local environment from `main`

Requirements: macOS with Docker Desktop (allow at least 6 GB of memory), and from
Homebrew `kind`, `kubectl`, `helm`, `openssl` and `node@22`. Use pnpm 10.17.1 and Python 3.
The first `make dev-up` downloads the kind node image, the signed Producer chart from
GitHub releases and container images from `ghcr.io` and Docker Hub.

```sh
git clone git@github.com:openkubes/ok-console.git && cd ok-console
pnpm install --frozen-lockfile
make dev-init          # attended: choose the Bootstrap password and keep it in your password manager
make dev-up            # first run creates ok-local-mgmt and ok-local-workload (about two minutes)
make dev-admin ARGS="initialize <your-name> --admin boot-operator"   # your Super Admin account
make dev-restart       # closes Bootstrap access
```

1. Import `~/.local/state/ok-console-dev/ok-console/tls/ca.pem` into a dedicated browser
   profile and open https://127.0.0.1:8787. Sign in with your account. The inventory shows
   `ok-local-mgmt` from live observations and nothing else.
2. Open **Register Existing Cluster**, keep **Outbound**, name the cluster, and select
   **Get install command**. In a terminal, run `eval "$(make -s dev-env)"`, paste the
   command and confirm in the browser tab that opens. Then run `make dev-restart`.
3. Open the cluster, select **Get kubeconfig** and then **Download kubeconfig** for the method you need. Then run
   `kubectl --kubeconfig <file> get pods`, which lists the `web` and `api` demo pods.

Daily use: `make dev-up` after a reboot, `make dev-restart` after code changes,
`make dev-status` to see what runs. `make dev-down` keeps the database and both clusters.
Only `make dev-reset` deletes anything. Details and settings are in
[local-dev.md](local-dev.md). If your default `node` is broken, okdev uses Homebrew `node@22`.
The variables are listed in [`.okdev.env.example`](../../.okdev.env.example).

## Ownership

Claude Code is the implementation agent for User Access Management and User Management,
Console UI/UX and navigation, Add-ons and the Resource Explorer, and development tooling. It
implements, tests, self-reviews and opens focused PRs. There are no routine handovers between
agents. The maintainer approves merges, release tags and every deployment to ok-shared. An
independent qualification (Codex) is requested only for security-critical changes and formal
releases.

## Development fast path

Use the cheapest loop that covers the change. Escalate only when the change crosses the boundary.

| Change touches | Loop | Typical feedback |
| --- | --- | --- |
| UI only | `pnpm dev` (fixture data, hot reload on save) | under 1 s |
| Any logic | `pnpm exec vitest run <paths>`; all frontend tests: `pnpm exec vitest run src` | seconds |
| Sign-in, session or a browser flow | `pnpm test:e2e:oidc` (disposable Keycloak and PostgreSQL, ports chosen at run time), or `pnpm exec playwright test <spec>` when ports 8787 and 8789 are free | minutes |
| BFF, PostgreSQL or a real cluster | `make dev-restart` in the worktree (see step 1 below) | one production build plus restart |
| Container behaviour | `docker build --build-arg VCS_REF="$(git rev-parse HEAD)" --build-arg VITE_CONSOLE_DATA_MODE=bff --build-arg VITE_CONSOLE_AUTH_MODE=breakglass --tag ok-console:dev-"$(git rev-parse --short=12 HEAD)" .` on a clean, committed tree | cached rebuilds are fast |

Local images stay local. Nothing in the fast path pushes to a registry or deploys. Only the
signed `dev-*` tag pipeline below publishes images, and only the maintainer starts it.

## From a local change to the ok-shared DEV Console

1. **Branch.** Create a worktree from `main`, for example
   `git worktree add -b feat/x ~/Engineering/worktrees/OpenKubes/ok-console/x origin/main`.
   To run it against your standard environment, put `OKDEV_NAME=ok-console` and
   `OKDEV_STATE_ROOT=$HOME/.local/state/ok-console-dev` in the worktree's `.okdev.env`. Run
   `make dev-restart` there. The same database, accounts and clusters stay in use.
2. **Test.** Run focused tests: `pnpm exec vitest run <paths>`. PostgreSQL suites need
   `OK_CONSOLE_TEST_POSTGRES_URL` pointing at a disposable `postgres:16-alpine` container,
   the CI image. Browser tests (`pnpm test:e2e`) use ports 8787 and 8789, so stop the local
   Console first (`make dev-down`). Check the change in the running local Console.
3. **Pull request.** Open a PR against `main`. Pull requests get no automatic CI run: the
   focused local tests above and an independent review are the pre-merge checks. When a
   change needs the full suite before merge (workflows, the image, PostgreSQL migrations,
   broad refactors, or a reviewer asks), start it by hand: `gh workflow run verify.yaml --ref <branch>`.
   The owner approves the merge, which is a squash merge. Update the Jira issue with the result.
4. **Main CI.** Every merge into `main` runs the full suite (`verify.yaml`: `console` with
   lint, unit, PostgreSQL, browser and image build; `ok200-macos`) once, without cancelling
   the run of an earlier merge. If it fails, fixing forward or reverting that merge comes
   before any further merge. Security qualification, deployment, signing and release gates
   are unchanged.
5. **Local `main`.** In the canonical checkout, run `git pull --ff-only` and then
   `make dev-restart`, so the standard local Console runs `main`.
6. **Image.** A release maintainer pushes a signed `dev-v*` or `dev-breakglass-v*` tag on a
   `main` commit. `publish-dev-image.yaml` builds, scans, signs and attests the image. Use
   only the printed digest. See [Development image publication](../../deploy/kubernetes/README.md#development-image-publication).
7. **ok-shared.** A reviewed PR pins that digest in `deploy/kubernetes/overlays/ok-shared-live`.
   The migration owner applies any new migrations first. Then only the Console Deployment is
   applied. See [Updating the DEV Console on ok-shared](../../deploy/kubernetes/README.md#updating-the-dev-console-on-ok-shared).
   This happens only with the maintainer's approval, and only with a signed digest.
8. **Evidence.** Keep run evidence under `~/Engineering-Evidence/` and link it from Jira.
   Remove merged worktrees.

## Known reproducibility gaps

- **macOS and Docker Desktop only.** Producers in kind reach the Console through
  `host.docker.internal`, and the Console listens on loopback. Docker Engine on Linux has
  neither by default. The installer opens the browser with `open` (macOS) or `xdg-open`.
- **Attended steps.** Bootstrap password, first account, browser trust of the local CA, and
  the browser confirmation during registration are manual by design.
- **Get Kubeconfig needs a restart.** It is enabled on the next `make dev-restart` after a
  registration, and only for one operator: `OKDEV_GATEWAY_OPERATOR` or the single Super Admin.
  More operators need an ADR decision (possession factor, see the
  [ADR-046 amendment](https://github.com/openkubes/openkubes/blob/main/architecture/decisions/ADR-Platform-046-amendment-ok258-local-gateway.md)).
- **Network and pre-release inputs.** The chart (0.5.0) comes from GitHub releases, the
  Producer image is the pre-release rc.32 from `ghcr.io`, and the demo image comes from
  Docker Hub, all digest-pinned. The first run needs network access, and Docker Hub rate
  limits may apply.
- **Resource inventory.** Every registered cluster, Outbound or Pull, reports the same default
  resource inventory (`openkubes.resource-inventory/v1`: Nodes, Namespaces, Pods, Deployments,
  ReplicaSets, StatefulSets, DaemonSets, Services, Jobs, CronJobs, PVCs, Events) once its
  Producer supports it (chart 0.8.0 or newer). There is no per-namespace or per-Deployment
  scope. A Super Admin sees everything; a Developer sees only assigned namespaces, and only
  the kinds Kubernetes RBAC lets them list there (R1). Nodes are withheld from Developers.
  The released Producer pinned by okdev (chart 0.5.0) reports no resource inventory, so the
  Resource Explorer shows only what its workload inventory carries until okdev moves to the
  new chart.
- **Partial-data banner.** The local primary Producer reports `partial` because no
  management plane is configured. The Console shows "Platform data is partially degraded".
  This is a genuine signal and is intentionally not hidden.
- **Local-only test failures.** Two `d4PgDiagnostics` timing tests fail on macOS on `main`
  too. CI on Linux is authoritative.

## Remaining local acceptance checks

Already accepted on the standard local Console:
- **Owner on 8787:** registration, Get Kubeconfig with `kubectl`, and denial after deregistration.
- **Owner on 8787:** re-registration.
- **Automated (scratch instance):** logout, restart, explicit revoke, and RBAC denials.

Open:
- **Persistence on 8787 (owner).** Confirm the re-registered cluster's kubeconfig keeps working
  after sign-out and after `make dev-restart`.
- **Lifetime policy on a real download.** As Super Admin, set a short lifetime, then **Never
  expires**. Check the download notice, and that existing credentials keep their expiry.
- **Account disablement.** Disable the operator, confirm the kubeconfig is denied at the next
  request, then re-enable.
- **Second machine.** Suchit reproduces this guide from `main` and reports deviations.
- **Linux.** Support the local environment on Linux as well (see the gaps above).
