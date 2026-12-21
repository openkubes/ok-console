# OpenKubes Console

OpenKubes Console is the web interface for observing Kubernetes clusters and
managing access. This repository began with the curated, frontend-only OpenKubes
Platform Console prototype from
[OK-153](https://kubernauts.atlassian.net/browse/OK-153), following the graphical
spike in OK-151 and the boundaries proposed in ADR-Platform-036. The guarded
authentication entry prototype is tracked in
[OK-154](https://kubernauts.atlassian.net/browse/OK-154) and ADR-Platform-037.

The canonical source lives at
[`openkubes/ok-console`](https://github.com/openkubes/ok-console).

![OpenKubes Console sign-in screen with federated identity, Local account, and break-glass sign-in options](docs/images/openkubes-console-login.webp)

The screenshot shows a configured development Console. See the [Release &
Deployment Inventory](https://github.com/openkubes/openkubes/blob/main/docs/releases/inventory.json)
for published candidates, deployments, and acceptance status.

> **Contracts. Clusters. Evidence.**

[![OpenKubes Console showing the Platform Overview with cluster posture, workload claims, and evidence-backed readiness](docs/images/openkubes-console-overview.jpg)](docs/images/openkubes-console-overview.jpg)

_The curated OpenKubes Platform Overview — contract-centered, evidence-first, and
designed for sovereign fleets._

### Console walkthrough

[![OpenKubes Console walkthrough showing sign-in, clusters, virtual machines, workloads, evidence and audit, cluster registration, and the platform overview](docs/images/openkubes-console-tour.gif)](docs/images/openkubes-console-tour.gif)

_The sign-in screen is shown for three seconds, followed by seven development
views at two seconds each._

## Run locally

For the synthetic Ask OKAI demo and its optional private local runtime, see the [OK AI developer quickstart](docs/development/OKAI-QUICKSTART.md). Run `make help` for the maintained developer commands.

For a local environment with PostgreSQL sessions and Local sign-in (`make dev-init`, `make dev-up`), or Get Kubeconfig qualification on kind (`make dev-kind`), see the [local development environment](docs/development/local-dev.md). The shared path from local change to the ok-shared DEV Console, including onboarding, is in the [development workflow](docs/development/workflow.md).

Prerequisites: Node.js 20 or newer and pnpm 9 or newer.

```bash
git clone https://github.com/openkubes/ok-console.git
cd ok-console
pnpm install
pnpm dev
```

Open the local URL printed by Vite. The production-shaped static build is created
with:

```bash
pnpm build
pnpm preview
```

### Data adapter modes

The Console defaults to a static recording (2026-08-21), shown as Stale/Unknown,
for local development, tests and deployments under
`OK_CONSOLE_DEPLOYMENT_POLICY=fixture-read-only` ([server policy](bff/deploymentPolicy.mjs)).
It never replaces live observed state; for source failures, restore the producer.
Copy `.env.example` to `.env.local` and select the read-only BFF adapter:

```bash
VITE_CONSOLE_DATA_MODE=bff
VITE_CONSOLE_BFF_URL=/api/console/v0
```

Both modes implement the same `ConsoleDataPort`. BFF responses are validated
against the Presentation Contract before mapping into view models. Credentials
remain same-origin and are never read from environment variables or browser
storage.

The browser authentication mode is separately explicit. The default
`VITE_CONSOLE_AUTH_MODE=prototype` preserves the deterministic graphical spike.
Every reviewed live handoff requires BFF data mode. Select the matching
authentication profile:

```bash
VITE_CONSOLE_DATA_MODE=bff
VITE_CONSOLE_AUTH_MODE=oidc # or bootstrap / breakglass
```

In live mode the Console first inspects the same-origin public session
projection. `oidc` exposes only the fixed federated start endpoint. `bootstrap`
exposes only the exceptional local form before federation exists. `breakglass`
keeps OIDC as the primary path and adds that local form for recovery. Match the
browser profile to `OK_CONSOLE_LOCAL_ACCESS_MODE`; the Vite value controls UI
exposure and is not a security boundary. The BFF independently enforces mode,
Origin, verifier, throttle, audit, and session policy.

Local credentials are sent once to the fixed same-origin BFF endpoint and are
cleared from React state after success or failure. The response contains only
the public session projection; the opaque session cookie remains HttpOnly and
is never read by React. Logout copies the readable session-bound CSRF cookie
into the required header and clears local UI state only after the BFF confirms
revocation. Any live mode with fixture data fails at startup rather than
presenting deterministic data as a real observation.

The OK-158 read-only BFF now runs as a separate local process. Start it in one
terminal and the BFF-backed Console in another:

```bash
OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true pnpm start:bff
VITE_CONSOLE_DATA_MODE=bff pnpm dev
```

Disabled BFF sessions require `OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true` and a
loopback bind (`127.0.0.1`, `::1`, or `localhost`) outside `NODE_ENV=production`.
Only disposable local clusters may additionally set
`OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED=true` to permit a Pod bind
and a production Node runtime. Browser `VITE_CONSOLE_AUTH_MODE` does not enable
BFF authorization.

Vite proxies `/api/console/v0` to the local BFF. Endpoints, security boundaries,
failure injection, and production evolution are documented in
[`bff/README.md`](bff/README.md).

### Secure runtime scaffold

OK-166 adds a same-origin runtime that serves the built Console and the fixed
`/api/console/v0` boundary from one non-root Node.js process. It exposes empty,
unauthenticated `/health/live` and dependency-aware `/health/ready` probes and
serves only allowlisted build assets with restrictive browser headers.

The digest-pinned multi-stage [`Dockerfile`](Dockerfile) and fail-closed
[`Kubernetes base`](deploy/kubernetes/README.md) are deployment scaffolding, not
a production approval. The base deliberately contains an unusable image digest,
`.invalid` endpoints, unresolved authority values, no Secret objects, and only a
default-deny NetworkPolicy. A reviewed target overlay must supply those values
and narrowly permit its real dependencies.

```bash
docker build --build-arg VCS_REF="$(git rev-parse HEAD)" --tag ok-console:local .
# Startup requires a configured PostgreSQL session runtime; see bff/README.md.
docker run --read-only --env-file /path/to/session-runtime.env \
  --publish 127.0.0.1:8787:8787 ok-console:local
```

Local container builds retain the browser `fixture` + `prototype` defaults.
The BFF refuses to start without explicit server authorization configuration.
The trusted development-tag workflow builds a separate `bff` + `bootstrap`
candidate and records those profiles in immutable OCI labels. That live browser
profile still fails closed unless PostgreSQL, mounted session/bootstrap files,
and the configured observed-state mTLS source are present; build-time mode
selection grants no runtime authority.

OK-169 adds the first development-image publication contract and an isolated
local Kind deployment proof. It preserves the secure base while running the
Console in explicit fixture/read-only mode without production credentials:

```bash
pnpm verify:kind
```

After the restart, the verifier waits up to 120 seconds for old ReplicaSet Pods
to disappear, then requires exactly one Pod of the current ReplicaSet, Ready and
non-terminating. Image-ID and NODE_ENV reads use that same Pod. The IPv4-only
port-forward must report `Forwarding from 127.0.0.1:<local-port>` for the exact
requested port within 30 seconds before HTTP probes run. An occupied local port,
an exited forwarder, or a missing/mismatched forwarding line fails verification
with failure diagnostics when capture is available.
After forwarding readiness, the first `/health/live` probe gets up to 30 attempts,
each with a five-second timeout and a one-second pause between failures.

The verifier requires Bash 4.4 or newer (`exec {fd}>` dynamic file descriptors,
waitable process-substitution `$!`, and `${var,,}` lowercase expansion in the
helper). On failure after this invocation created the cluster, when `timeout` is
available it prints `Failure diagnostics: <directory>` as it exits.
The private temporary directory is `${TMPDIR:-/tmp}/ok-console-ok200-failure.*`;
retain it for diagnosis and remove it when no longer needed. Successful
verification skips capture unless the subsequent Kind cluster deletion fails;
that teardown failure captures diagnostics even though verification passed, and
the overall exit status is the cleanup failure's non-zero status.
Preflight refusals (including an existing unowned cluster) and exit status
130/143 skip capture. `timeout` is optional: without it, failure capture is skipped with
`timeout unavailable; capture skipped` on stderr and no artifact path is printed.
The raw port-forward log is not echoed to the terminal.

The artifact contains:

- `capture.txt`: capture timestamps, elapsed verification time, and budget limits.
- `port-forward.txt`: allowlisted forwarding events, normalized HTTP request
  timing/status and host-free path classes, and known error classes.
- `listener.txt`: local listener state for the requested port.
- `netstat.txt`: local `/proc/net/netstat` ListenOverflows/ListenDrops at
  verification start and capture time, plus their deltas when available.
- `versions.txt`: client/tool versions and the owned Kind node's containerd version.
- `workloads.txt`: selected Pod/ReplicaSet identity, ownership and readiness fields.

Capture is best effort: commands have a three-second limit clamped to the remaining
26-second capture budget, with a 29-second outer timeout and one-second kill grace.
Files have individual byte limits, including 16 KiB for port-forward output, and
an aggregate 256 KiB cap. Only allowlisted fields and normalized error classes reach
disk; raw URLs, query strings, headers, kubeconfigs, arbitrary stderr and application
logs are discarded. Unsupported log formats, missing tools, timeouts or truncation
can leave incomplete evidence. Local counters cover the host network namespace and
may include unrelated activity; they do not prove a Pod-network cause. Capture
preserves the verification exit status and does not establish the cause of
signature 2.

The complete candidate lifecycle, digest-verification commands, retained-cluster
option, and production boundary are documented in the
[`Kubernetes deployment runbook`](deploy/kubernetes/README.md). The evolving
source, publication, and review record lives in
[`docs/evidence/ok-169`](docs/evidence/ok-169/README.md).

## Verification

The responsive acceptance record for the OK-159 Developer B slice, including
desktop, compact navigation, cluster detail, and BFF-unavailable screenshots,
lives in [`docs/evidence/ok-159`](docs/evidence/ok-159/README.md).

The evidence-backed OK-161 spike outcome is **GO** for the next curated,
read-only implementation phase—not production readiness. The decision, risks,
follow-ups and ADR disposition are recorded in
[`docs/evidence/ok-161`](docs/evidence/ok-161/README.md).

The OK-163 security work includes a versioned, fail-closed session and
authorization contract plus an explicit
[`threat model`](docs/security/ok-163-threat-model.md). These artifacts do not
turn the graphical login simulation into production authentication.

The candidate
[`security deployment profile`](docs/security/ok-163-deployment-profile.md)
defines the same-origin topology, workload restrictions, secret rotation,
database roles, Evidence operations, and remaining production gates. The
independent-review surface and Jira acceptance mapping are assembled in the
[`OK-163 security acceptance record`](docs/evidence/ok-163/README.md).

The production session-store proposal is
[ADR-Platform-038](https://github.com/openkubes/openkubes/blob/main/architecture/decisions/ADR-Platform-038-console-session-store.md).
Its PostgreSQL reference adapter, envelope encryption and real-database
conformance suite live under `bff/security`. The runtime selects it explicitly
and never falls back to memory. The first server-side OIDC Authorization Code +
PKCE boundary uses one-time encrypted PostgreSQL flow state and an explicit
issuer-subject mapping. An independently disabled Bootstrap/BreakGlass endpoint
adds memory-hard verification, shared rate limits and durable audit Evidence;
explicit browser profiles connect to both reviewed server boundaries.

```bash
pnpm lint
pnpm test
pnpm test:bff
pnpm test:contract
pnpm test:deployment
pnpm test:e2e # requires the Playwright Chromium install
pnpm test:postgres # requires OK_CONSOLE_TEST_POSTGRES_URL
pnpm build
```

The production-shaped Chromium journeys, strict automated WCAG A/AA baseline,
keyboard checks, failure matrix, and screenshot artifact policy are documented
in the [`OK-164 acceptance record`](docs/evidence/ok-164/README.md).

The OK-169 evidence record distinguishes a workstation build from an immutable
GHCR development candidate and from a future production release. Publication is
not complete until the protected tag workflow records the digest, attestations,
signature, vulnerability result, and a Kind deployment of that exact digest.

## Presentation Contract

The first read-only Console/BFF boundary is tracked by
[OK-160](https://kubernauts.atlassian.net/browse/OK-160). Its candidate
`console.openkubes.io/v0alpha1` JSON Schema, TypeScript types, runtime validation,
stable success/error examples, compatibility behavior, and redaction rules live
in [`contracts/presentation/v0alpha1`](contracts/presentation/v0alpha1).

This contract is intentionally product-oriented: the browser consumes Session,
Overview, Cluster, and Evidence-reference projections, never raw Kubernetes
resources or a generic backend proxy.

## Prototype boundaries

- Fixture-mode browser content comes from `src/data/fixtures.ts`; BFF-mode content
  comes through the controlled observed-state adapter in `bff/adapters`.
- `ConsoleDataPort` is the narrow replacement seam for a future backend adapter.
- Cluster, Capability, Workload Claim, Agent Definition, Agent Deployment, and
  Evidence v0 presentation shapes live in `src/domain/contracts.ts`.
- The Console does not provision clusters. Provisioning and infrastructure lifecycle
  belong to OK CLI and declarative GitOps; the Console registers existing clusters.
- Cluster Shell is a simulated diagnostic experience. It keeps cluster, namespace,
  authority, expiry, and evidence context visible, but creates no terminal process,
  WebSocket, credential, kubeconfig, or backend session. A small read-only allowlist
  returns deterministic responses; mutating commands are visibly blocked.
- AI Agents is a curated catalog and guarded placement prototype. It exposes
  capability fit, tool authority, provenance, and a reviewable
  `AgentDeploymentClaim`; only Worker Clusters are eligible and `ok-mgmt` is never
  offered as a target. The flow creates no workload, API request, or backend state.
- Register Existing Cluster is a guarded external-fleet prototype. It keeps lifecycle
  ownership external, defaults to observe-only authority, rejects browser kubeconfig
  upload, and previews a reviewable `ExternalClusterRegistration`. Discovery and
  registration are deterministic simulations and create no connector, credential,
  Secret, ProviderConfig, API request, or backend state.
- Authentication entry remains an in-memory interaction in the default prototype
  mode. In explicit live mode, OIDC redirects through the BFF, restores only the
  public session projection, and performs CSRF-bound server logout. Explicit
  Bootstrap/BreakGlass profiles submit the guarded local form only to the reviewed,
  independently configured server boundary.
- Provider-specific production acceptance, RBAC lifecycle, account recovery,
  live Kubernetes access, deployable target overlays, generic schema rendering,
  and AI-driven runtime adaptation are deliberately out of scope.

## Architecture seams

| ADR-036 concern | Prototype location |
|---|---|
| Domain/presentation shapes | `src/domain/contracts.ts` and `contracts/presentation/v0alpha1` |
| Observed state | `Cluster.lifecycle` and `Readiness` |
| Evidence projection | `EvidenceRef` and Evidence drawer |
| Presentation mapping | curated React views and design tokens |
| Compatibility | `Cluster.compatibility` and visible contract strip |
| Diagnostic session | simulated Cluster Shell with read-only guardrails |
| Agent placement | simulated `AgentDeploymentClaim` with capability and authority review |
| External cluster registration | simulated `ExternalClusterRegistration` with explicit ownership and management scope |
| Authentication entry | federated-first OIDC and guarded local break-glass simulations with in-memory session state |

The supported presentation mapping is inspectable as
`console.openkubes.io/v0alpha1`. Unknown compatibility remains read-only and no UI
control is presented as a security boundary.

### CLI-first ordinary local identity (non-production only)

The opt-in host-process `ok-local` profile supports named local users and attended CLI
administration without OIDC. See [setup, restrictions and recovery](docs/security/ok214-local-identity.md).
Administrators manage Local accounts on the Console **Users** page (OK-260). The User & Project Management preview remains a simulation.
