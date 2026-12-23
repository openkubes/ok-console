# Fixture investigations

The [local Ask OKAI launcher](../../docs/development/OKAI-QUICKSTART.md) evaluates **synthetic** packs. The default mock
uses deterministic reasoning. The optional profile uses a local model. Both profiles store results in a bounded
in-memory map, avoid live cluster access and bind results and evidence to the exact authenticated session.

The isolated launcher sets `OK_CONSOLE_INVESTIGATION_PACKS_DIR` to the bundled packs. The BFF validates each pack
before it starts. The standard Console entry point now rejects this variable. To run the fixture demo, remove any
standard-server override and use `make okai-demo` from the Console checkout.

## API (`/api/console/v0`)

| Method | Path | Result |
|---|---|---|
| GET | `/investigations/scenarios` | `InvestigationScenarioList` |
| POST | `/investigations` with `{"scenarioId": "…"}` (only this field) | `201 InvestigationResult` |
| GET | `/investigations/{investigationId}` | `InvestigationResult` |
| GET | `/investigations/{investigationId}/evidence/{evidenceId}` | `InvestigationEvidence` (content, digest, integrity) |

Under `OK_CONSOLE_DEPLOYMENT_POLICY=fixture-read-only` the only investigation write is `POST /investigations`
(`FIXTURE_EVALUATION_WRITES`). A start evaluates the selected synthetic pack and requires an authorized session,
a matching Console origin and CSRF verification.

## Shared Dev pilot build

The signed Dev `bff/breakglass` build includes the WP04b pilot UI. The Console
lists the synthetic scenarios only when the explicit backend pilot policy is
enabled and the existing OIDC pilot session is authorized. The live composition
defaults off. Provider and model provenance stays in the server-side result.
The other standard build profiles exclude the pilot UI.

## Verification

Each claim cites one fact as `<evidence_id>#<json-pointer>` (`fact_refs` of the platform-diagnostics 1.2.0 draft) and states an assertion
(`equals`, `gte`, `lte`, `contains`, `excludes`, `exists`). Values follow the approved verification vocabulary:

| Level | Values | Rule here |
|---|---|---|
| Evidence chain | `verified`, `rejected` | Digest of each evidence item over canonical JSON (`method: fixture-digest`). No issuer signatures: not the signed-chain verification required for live operation |
| Claim | `supported`, `contradicted`, `unverifiable`, `invalid` | `supported` only if the evidence exists, is cited by the hypothesis, is intact, belongs to the target cluster and the fact satisfies the assertion |
| Hypothesis | `consistent`, `inconsistent`, `not_assessed` | Any contradicted claim → `inconsistent`; at least one supported and none contradicted → `consistent`; blocked basis → `not_assessed` |
| Basis | `established`, `blocked` | All critical checks CHK-01 (integrity), CHK-02 (cluster binding), CHK-03 (nothing executed) passed |
| Assessment | `fully_supported`, `partially_supported`, `unsupported`, `check_failed`, `withheld` | From required checks CHK-04 (claims of the leading hypothesis) and CHK-05 (its consistency) |
| Outcome | `completed`, `inconclusive` | `completed` only with an established basis, a fully or partially supported assessment and a consistent **leading** hypothesis. A consistent alternative does not complete a run whose leading hypothesis is refuted |

## Recommendations

`executionStatus` is always `not_executed`; packs cannot declare execution fields and no route acts on a
recommendation. `eligible: true` means **only** that the recommendation is evidence-based and suitable for human review
(outcome `completed`, every hypothesis it is based on `consistent`). It is never an execution authorization.

## Time and freshness

| Field | Meaning |
|---|---|
| `evidence[].collectedAt`, `source.observedAt`, `meta.observedAt` | Collection time recorded in the fixture (latest one for the result). Not observed by this Console |
| `startedAt`, `completedAt` | Evaluation time of this Console |
| `source.freshness`, `meta.freshness` | Always `Unknown` (presentation-contract value): a fixture is no live observation, so its freshness cannot be established |

`reproducibility.resultDigest` covers everything except the investigation and correlation ids and the evaluation times: the same pack gives the same digest.

## Tests

`bff/investigations/*.test.ts` use the neutral `test-fixtures/example-crashloop.json`. Packs maintained elsewhere can
be run through the same contract and manipulation tests:

```sh
OK_CONSOLE_TEST_INVESTIGATION_PACKS_DIR=/abs/path/to/packs pnpm exec vitest run bff/investigations
```
