# OpenKubes Console architecture

This directory contains versioned architecture artifacts for the OpenKubes Console.
See the [Console architecture ADR](https://github.com/openkubes/openkubes/blob/main/architecture/decisions/ADR-Platform-036-openkubes-console-architecture.md)
for the design and the [Presentation Contract](../../contracts/presentation/v0alpha1)
for versioned interface behavior.

## Current references

- [Release scope and limitations](https://github.com/openkubes/ok-console/releases)
- [Cluster registration and access](../install/access-setup.md)
- [Application catalog contract](../../contracts/catalog/v0alpha1/)
- [Runtime and verification](../development/runtime-and-verification.md)

## Historical first read-only vertical slice

- [Component diagram](ok-155-component-architecture.png) for the initial browser and BFF integration
- [Editable Graphviz source](ok-155-component-architecture.dot)
- [Backend-for-Frontend guide](../../bff/README.md) for endpoints, security controls and local integration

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
- **Red dashed — Deferred:** mutation paths outside the initial read-only slice.

Architecture changes should update the editable source, regenerate the PNG and
link the corresponding public decision record in the same pull request.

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
