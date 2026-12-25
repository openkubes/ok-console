# Metrics contract: `openkubes.metric-series/v1`

The Observability add-on's Metrics view reads measured CPU and memory usage through a contract the Console owns. It doesn't depend on a particular metrics backend. The contract is defined in `src/addons/observability/metrics/contract.ts`.

## Status

- **Shipped:** the contract, its normalizer, the charts, and a synthetic source used only in fixture mode and in tests.
- **Not shipped:** a real source. A Console session against the BFF shows "No metrics source connected". Adding a BFF read, a permission or a connection to a metrics backend needs separate approval.

## Boundary

- The browser asks for one **named signal** (`node.cpu.usage`, `node.memory.usage`, `namespace.cpu.usage`, `namespace.memory.usage`) of one cluster over a fixed range (`1h`, `6h`, `24h`). It never sends PromQL or any other query language.
- A future server-side source projects a Prometheus-compatible `GET /api/v1/query_range` into the closed shape and authorizes first. Namespace signals cover only the namespaces released to the session. Node signals need a session that is released cluster-scoped data, otherwise the answer is `withheld`.
- Usage is measured and is never derived from capacity or allocatable. The view compares the peak with the declared allocatable from the resource inventory and labels the two separately.

## Reference queries for a future source (not executed anywhere today)

These queries are adapted from the reviewed Kite v0.22.0 Prometheus client (`pkg/prometheus/client.go` at `6ea64e7680398e1e16fef7579f77e65917f4a76d`, Apache-2.0). They use cAdvisor and kube-state-metrics series. Steps and rate windows follow the same client: 1h → 2m step and 2m window, 6h → 5m and 5m, 24h → 30m and 30m. Windows are aligned to the step.

| Signal | Query (`$w` = rate window, `$ns` = released namespaces) |
| --- | --- |
| `node.cpu.usage` (cores) | `sum by (node) (rate(container_cpu_usage_seconds_total{container!="",container!="POD"}[$w]))` |
| `node.memory.usage` (bytes) | `sum by (node) (max by (node, namespace, pod, container) (container_memory_working_set_bytes{container!="",container!="POD"}))` |
| `namespace.cpu.usage` (cores) | `sum by (namespace) (rate(container_cpu_usage_seconds_total{container!="",container!="POD",namespace=~"$ns"}[$w]))` |
| `namespace.memory.usage` (bytes) | `sum by (namespace) (max by (namespace, pod, container) (container_memory_working_set_bytes{container!="",container!="POD",namespace=~"$ns"}))` |

Whether the `node` label is present depends on how the cluster's scrape configuration relabels cAdvisor targets. A source must verify this against the actual OpenKubes observability stack before it claims `observed`.
