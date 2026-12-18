# OpenKubes Console architecture

This directory contains versioned architecture artefacts for the OpenKubes Console.
Confluence provides the living narrative specification; this repository remains the
canonical home for files that must evolve with the source code and be reviewed in
pull requests.

## OK-155 — first read-only vertical slice

- [`ok-155-component-architecture.png`](ok-155-component-architecture.png) — rendered diagram for documentation and presentations
- [`ok-155-component-architecture.dot`](ok-155-component-architecture.dot) — editable Graphviz source
- [Jira OK-155](https://kubernauts.atlassian.net/browse/OK-155) — spike scope and delivery tracking
- [`../../bff/README.md`](../../bff/README.md) — executable OK-158 BFF boundary,
  endpoints, security controls, and local integration

Regenerate the PNG after changing the source:

```sh
dot -Tpng -Gdpi=180 \
  docs/architecture/ok-155-component-architecture.dot \
  -o docs/architecture/ok-155-component-architecture.png
```

## Ownership legend

- **Blue — Developer B:** browser application, frontend state and typed BFF adapter.
- **Orange — Shared:** Presentation Contract v0, response semantics and contract tests.
- **Green — Developer A:** read-only BFF, query services, normalization and backend integration.
- **Grey — Sources:** deterministic fixtures and observed OpenKubes state.
- **Red dashed — Deferred:** mutation paths outside the OK-155 spike.

Architecture changes should update the editable source, regenerate the PNG and
link the corresponding Jira decision or ADR in the same pull request.

## Authoritative Cluster API availability

The Console can bind the optional Cluster API observation in the existing
`observed.openkubes.io/v0alpha2` response to a managed cluster. Set the server-side
enrollment file's `lifecycleBindings` to an array of objects with
`sourceRouteId`, `targetRouteId`, `namespace`, `name` and `uid`. The two existing
private Pull routes must pin distinct Kubernetes UIDs in the same scope. The
target must already have a stable Kubernetes Evidence reference. The resource
`uid` identifies the Cluster API object and is distinct from the target's
Kubernetes UID. Verify the mapping against the authoritative API endpoint when
configuring the binding.

The optional `lifecycleEvidenceId` in the Presentation Contract identifies the
availability Evidence. The original `evidenceId` still identifies Kubernetes
health. A fresh `Available=True` gives Ready, a fresh `False` gives Pending and
unverified availability gives Unknown. The binding is read-only and carries no
lifecycle authority to change resources.
