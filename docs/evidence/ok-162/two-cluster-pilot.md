# OK-162 two-cluster read-only pilot

The primary Console observed-state source supplies the authorised catalog, management plane, placements, and fleet counters. When the pilot is enabled, the catalog entry for `cluster-ok-ai` in environment `ok-shared` and tenant `platform` can receive one secondary hosting observation. The primary evidence ID stays the public reference. The secondary hosting Evidence must match that cluster and owner and must pass the cross-source collision check.

The cluster list can report incomplete coverage while primary detail and Evidence reads retain their own source timestamps and freshness. A failed secondary read leaves the existing catalog entry visible with Unknown readiness. Valid stale Evidence retains its own timestamp and is presented as Stale. Inventory uses the existing `workloadInventory/v1` projection and the Workloads cluster selector.

## Configuration

Set all four values on the pilot BFF in explicit `openkubes` mode.

- `OK_CONSOLE_OK162_SECONDARY_URL` is the distinct HTTPS `/api/console-observed-state/v0alpha2` endpoint.
- `OK_CONSOLE_OK162_SECONDARY_CA_FILE`, `OK_CONSOLE_OK162_SECONDARY_CLIENT_CERT_FILE`, and `OK_CONSOLE_OK162_SECONDARY_CLIENT_KEY_FILE` point to the mounted secondary mTLS files.

The secondary request has a one-second deadline and uses the existing observation freshness window. The existing `GET /api/console/v0/overview` accepts the explicit `workloadClusterId=cluster-ok-ai` query when the caller has both platform and cluster read access and sends `X-OpenKubes-Workload-Inventory: v1`. The unqualified overview remains the primary view.

Removing the four settings disables the secondary source. DEV activation requires a separately approved release and a signed inventory-capable producer digest. The pilot overlay can add the secondary connection while pointing the primary configuration at the existing service and image configuration.

## Disposable qualification on 17 December 2026

Two independent, loopback-only Kind clusters ran the same producer protocol with separate mTLS roots. The primary used the signed rc.22 ARM64 image `sha256:622100bd235ba53fbcb232c5edef148abd8cfc1255fd6cf5471f9f7671a6edb5`. The secondary used a local build from OpenKubes `41b0c28d6a0a7329f84be4559389c7676643cefb`. Each producer read a synthetic Deployment through its own real Kubernetes API. The browser used the normal Console build with a disposable test identity.

| Check | Result |
| --- | --- |
| Real producer connections and view | Direct mTLS reads passed on both origins. The scoped inventory request returned the secondary Deployment and its owned Pod. Chromium displayed both via the existing Workloads selector and Pod view. |
| Ownership and references | The list retained one management row. The cluster and Evidence endpoints used the same public reference. A caller outside the tenant did not contact the secondary. A caller without cluster read permission received 403 on the inventory selection. |
| Failure isolation | Physically scaling the secondary producer to zero returned Unknown for `ok-ai`. A bounded timeout, wrong cluster or ownership, wrong Evidence binding, and a cross-source Evidence collision also returned Unknown. Stale hosting Evidence returned Stale with Unknown readiness. In each case the primary detail and Evidence stayed Current and kept the timestamps and revision from their own response. |
| Inventory isolation | Foreign-cluster and stale inventory returned unavailable independently of cluster health. Both producer ServiceAccounts were denied Secret reads, exec, and Deployment mutation. |
| Regression | Build and lint passed, as did 848 focused Console tests and 57 upstream producer tests. |

The qualification relay applied timeout and response changes to reads from the real secondary producer over mTLS. The two-cluster test validated the Console against those variants and a real secondary shutdown. The local image is a qualification artifact. [Upstream inventory revision](https://github.com/openkubes/openkubes/pull/572) · [Legacy producer release](https://github.com/openkubes/openkubes/actions/runs/46027252323)
