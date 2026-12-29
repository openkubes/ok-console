# OpenKubes Console Presentation Contract v0alpha1

The browser and BFF implement this versioned interface. Final consumer/provider
acceptance remains pending. Changes require review and conformance checks on
both sides. See the [release and deployment inventory](https://github.com/openkubes/openkubes/blob/main/docs/releases/inventory.json)
for deployment acceptance.

This directory is the version-controlled boundary between the Console browser
and its read-only Backend-for-Frontend (BFF). It models OpenKubes product views;
it is deliberately not a Kubernetes API, provider API, or generic object proxy.

## Contract identity

- API version: `console.openkubes.io/v0alpha1`
- JSON Schema: [`schema.json`](schema.json)
- TypeScript model and tolerant runtime validation:
  [`src/domain/presentationContract.ts`](../../../src/domain/presentationContract.ts)
- Stable payloads: [`examples/`](examples)
- Read-only BFF provider: [`bff/`](../../../bff)
- Provider tests: [`bff/app.test.ts`](../../../bff/app.test.ts)
- [Shared schema and fixture pin](https://github.com/openkubes/ok-console/pull/198) documents the conformance checks.

## Read-only resource kinds

| Kind | Purpose | Candidate endpoint |
| --- | --- | --- |
| `SessionContext` | Redacted identity, environment and coarse UI permissions | `GET /api/console/v0/session` |
| `PlatformOverview` | Aggregate posture and management-plane summary | `GET /api/console/v0/overview` |
| `ClusterList` | Stable cluster summary projections | `GET /api/console/v0/clusters` |
| `ClusterDetail` | Lifecycle, capabilities and evidence references | `GET /api/console/v0/clusters/{clusterId}` |
| `EvidenceReference` | Redaction-safe evidence metadata and authorized drill-down reference | `GET /api/console/v0/evidence/{evidenceId}` |
| `Error` | Bounded machine and user-facing failure information | all endpoints |

Endpoint paths remain candidate implementation details. The resource semantics,
envelopes and compatibility behavior are the shared contract.

An authenticated `GET /overview` can request `X-OpenKubes-Workload-Inventory: v1`.
When supported by the configured source, `data.workloadInventory` carries a
bounded `openkubes.workload-inventory/v1` projection for the authorized hosting
cluster. `unavailable` means the inventory could not be established. An
`observed` inventory contains Deployment, owned ReplicaSet and Pod, and UID-scoped Event
summaries. Each Pod's ReplicaSet name and UID must match an entry in the same Deployment.
An empty Events array indicates a completed UID-scoped read with no matching Events.
`events: null` signals unavailable Events for that resource.
The scope is server-configured. Other endpoints and requests without
the header retain the existing payload.

A request that sends both `X-OpenKubes-Workload-Inventory: v1` and
`X-OpenKubes-Resource-Inventory: v1` (only the Resource Explorer does) can also receive
`data.resourceInventory`: the default `openkubes.resource-inventory/v1` of the same cluster
(selected with `?workloadClusterId=` or the primary cluster). It carries up to nineteen kinds,
each with `status`, `truncated` and closed, bounded `items`. The seven kinds added on 2026-12-25 (Ingresses,
NetworkPolicies, HorizontalPodAutoscalers, PodDisruptionBudgets, ServiceAccounts, PersistentVolumes and
StorageClasses) are optional: an older Producer reports them as `unavailable`. A kind is `forbidden` or `unavailable`
when the Producer could not list it, and `withheld` when the Console's R1 release filter does
not release it to the session (Nodes, PersistentVolumes and StorageClasses for every session without
`inventory.all`; a namespaced kind when Kubernetes allows `list` in none of the assigned namespaces). Such kinds carry
no rows.

For a namespace-limited session, two more rules apply:

- Each released namespaced kind lists `releasedNamespaces`. A namespace that is missing from it is not visible to the
  session, which is different from "nothing exists there".
- Hidden-target rule: a released row names another object only where the session may list that object's kind in that
  namespace. Otherwise the name (and an owner's `uid`) is `null` and the field is listed in the row's
  `hiddenReferences`. This applies to `ownerRefs`, `nodeName`, `serviceName`, `storageClass`, Ingress `services`, the
  scale `target` and the Event `object`. Cluster-scoped objects and kinds outside the inventory are never named to such
  a session.
- A hidden Event `object` keeps its `namespace` only when it is the Event's own namespace; any other namespace is `null`.
- `truncated` is `false` for released kinds, because the Producer's hint describes the whole cluster. NetworkPolicies are
  the exception: their hint is kept, so an incomplete policy list is never read as "no policy".

`ClusterList` can carry an optional, closed `data.visibility` block (Console v1.2.7, `visibility.all`). It appears only
for an OIDC session that holds `visibility.all` without `inventory.all`. With `status: available` its `clusters` are
display-only rows for the installation's activated clusters that `items` does not already list: `name`, `role`,
`readiness`, `kubernetesVersion`, `freshness` and `observedAt`. Rows carry no cluster ID, Evidence reference or other
selector, so no other request can address them. `readiness` is `Unknown` unless the row's own observation is current.
With `status: unavailable`, `reason` is `signInRequired` or `notAuthorized` and `clusters` is empty. A response
without the block is the earlier `ClusterList`. The browser withholds the rows once the list observation ages.

## Envelope decisions

Every successful response contains:

- `apiVersion` and a closed `kind` for dispatch;
- a resource-specific `data` projection;
- `meta.contractVersion` for explicit compatibility;
- `meta.observedAt` and `meta.freshness` so HTTP success never implies readiness;
- `meta.correlationId` for safe diagnostics;
- optional source revision and bounded warnings.

Every failure contains a stable error code, a redaction-safe message,
retryability, a correlation ID, and optional safe details. Stack traces and raw
backend responses never cross the boundary.

`Error.error.reason` is optional and absent-tolerant; the contract version remains
`console.openkubes.io/v0alpha1`. Its value set is closed: `CERTIFICATE_VERIFICATION`,
`TRANSPORT_FAILURE`, `TRANSPORT_AMBIGUOUS`, `PEER_TLS_ALERT`,
`DEADLINE_EXCEEDED`, `BODY_DEADLINE_EXCEEDED`, `TLS_PROTOCOL_FAILURE`,
`IDENTITY_REJECTED`, `HTTP_SERVER_ERROR`, `HTTP_NON_SUCCESS`, and `UNCLASSIFIED`.
The browser rejects a present unknown reason as incompatible. Adding a reason
value therefore requires a contract version change. No new browser UI is required.

The previous schema set `error.additionalProperties: false`. A strict validator
holding that schema rejects new 503 bodies containing `reason`; no such consumer
was found in the workspace. An absent reason remains valid under both schemas.
The browser's tolerance of unknown fields does not extend to unknown values of
this recognized field.

Three copies of the vocabulary are maintained: classifier outputs, schema enum,
and the browser validator's `CONSOLE_ERROR_REASONS` tuple. The TypeScript reason
union is derived from the tuple.

## Compatibility behavior

- A different `apiVersion`, unknown `kind`, or invalid required field fails
  closed as incompatible and remains read-only.
- Consumers must ignore additive fields they do not understand.
- Unknown enum values must enter an explicit incompatible/fallback state; they
  must not crash a view or be interpreted as ready.
- Removing a field or changing its meaning requires a new contract version.
- Examples are stable test vectors. Changes require Developer A and Developer B
  review in the same pull request.

The JSON Schema is the producer-facing structural definition. The TypeScript
validator intentionally checks the stable compatibility and security boundary
without rejecting harmless additive fields, which keeps consumers tolerant.

## Security and redaction rules

Responses must never contain a field representing a token, bearer token,
refresh token, client secret, password, private key, kubeconfig, Secret, or raw
credential. Runtime validation rejects these field names recursively.

`EvidenceReference` is metadata, not an unrestricted Evidence payload. The BFF
decides whether an authorized drill-down reference may be returned. The browser
does not receive backend credentials to follow that reference directly.

## Consumer/provider workflow

1. Both developers review the schema, TypeScript types and stable examples.
2. Developer B consumes the examples through `ConsoleDataPort` and keeps the
   current fixture adapter behind the same port.
3. Developer A returns the same examples from provider contract tests before
   connecting observed state.
4. Both sides run:

   ```bash
   pnpm test:contract
   ```

5. Any intentional contract change updates the schema, TypeScript model,
   examples, tests and this document together. Link any governing public ADR in the pull request.

## Explicit non-goals

- Mutation requests and operation grants.
- Create/Register Cluster, Agent deployment, or Shell sessions.
- Raw Kubernetes resources or arbitrary proxy paths.
- Production OIDC, RBAC, tenant policy, or credential transport.
- Schema-generated or AI-adaptive runtime UI.

Those capabilities require separate contracts and security reviews after the
read-only slice is proven.

## Local development assurance variant

The paired provider/consumer add the closed assurance value `Local development` for
ordinary local sessions; they must never render them as Break glass or MFA. Existing
values retain their semantics. Older consumers fail closed on the new variant.

## Virtual Machine Inventory

An authenticated `GET /overview` can request `X-OpenKubes-Virtual-Machine-Inventory: v1`.
The BFF also requires `clusters.read` and visibility of the hosting cluster in the
existing tenant scope. When enabled on the source, `data.virtualMachineInventory`
carries a bounded `openkubes.virtual-machine-inventory/v1` projection.
The source reports `unavailable` for incomplete reads. An observed inventory may
contain zero VMs. It carries at most 100 VMs. When more VMs exist in the configured
namespaces, the observed inventory carries the first 100 and the optional
`truncated: true`. Absence of `truncated` means the list is complete; `truncated`
never accompanies `unavailable`.

Freshness is presentation-only: the BFF adds `stale: true` to an observed
inventory whose rows are outside the freshness window (aged inventory, stale
source, or an unreachable source with a previously observed inventory). The
rows and `observedAt` are the last observation; the browser shows them marked
stale. A Producer cannot set `stale`, and a Producer-reported `unavailable`
stays `unavailable`. An unknown `management` value from a newer Producer is
presented as `Unverified`; other unknown fields are ignored.

`GET /overview?vmClusterId=<cluster id>` with the same header selects the VM
inventory of one authorized cluster (primary, Pull or Outbound). It requires
`clusters.read` (403 otherwise) and exactly one selector in the `cluster-<name>`
form (400 otherwise). `data.virtualMachineInventory` is absent when that cluster
reports no VM inventory, or when the cluster is unknown or not visible. A stale
or unreachable source returns the last observed inventory marked `stale`, or no
inventory when none was observed. For Pull clusters the last inventory is held
in BFF process memory (bounded, per enrollment); after a restart the tab stays
hidden until the next current observation. Outbound replays its persisted
snapshot.

The management classification is `OpenKubes` (owned by a verified OpenKubesVM
controller), `CAPK` (owned by a Cluster API KubevirtMachine verified by UID),
`KubeVirt` (native, no controller owner) or `Unverified` (a claimed owner that
could not be verified). The Console defaults to the OpenKubes-owned VMs and
filters only by this field.

VM entries contain name, namespace, management classification, status,
conditions, compute, OS, storage, and addresses. Storage, compute and OS values
can be unknown when the corresponding observations are unavailable.

## Configured overview metrics

`PlatformOverview.data.capabilities`, `workloadClaims` and `openFindings` stay
required, as in RC.46. A category no source observes carries null leaves
(unknown), never invented values. `capabilities` is configured once the
authorized projection carries capability records or the Producer declares it;
`workloadClaims` and `openFindings` only when the Producer declares them in the
optional observed-state field `data.metricCoverage`.

A client that sends the request header `X-OpenKubes-Metric-Coverage: v1`
additionally receives the optional `data.configuredMetrics`: the distinct
configured category names. A category not listed is not configured; the browser
shows no card and reports no degradation for it. A listed category with null
leaves is a genuine observation gap and is shown as unavailable. Without the
header the response is unchanged and validates against the RC.46 schema
(`bff/fixtures/compat/presentation-v0alpha1-rc46.schema.json`, checked in
`bff/presentation.test.ts`); a browser that receives no declaration treats every
category as configured.

## Shared conformance baseline

[`baseline.json`](baseline.json) records the source commit for the schema and
examples and pins their SHA-256 digests alongside the conformance suite's digest.
`pnpm test:contract` checks the pins and runs the strict JSON Schema suite
and the Console's tolerant browser validator tests. The suite validates the VM
fixture at the inventory field in `PlatformOverview`. Downstream consumers copy
the schema, examples, suite and pin from one reviewed revision and run the
suite against their local copies. Release incompatible wire changes under
a new contract version. Version downstream resource profiles separately
from this base.
