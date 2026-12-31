# Console release publication

`.github/workflows/publish-release.yaml` publishes a Console release when a signed `console-v<version>` tag on `main`
is pushed. Since Console 1.4.1 it qualifies the image **before** anything becomes public. Console 1.4.0 was built and
pushed first and failed its vulnerability gate afterwards, which left an unsigned public image and no release.

## Order

1. **Tests:** the full suites, including PostgreSQL, and the release-version check.
2. **Build without pushing:** a two-platform image as an OCI archive on the runner (`type=oci`).
3. **Verify the build:** `oci-image.sh layouts` checks every blob against its digest and that the index holds exactly
   linux/amd64 and linux/arm64, with matching configurations. It writes one scan layout per platform that points at
   that platform's manifest.
4. **Vulnerability gate:** Trivy runs on both platforms with the same thresholds as before (CRITICAL and HIGH, unfixed
   findings ignored).
   - The database comes from `ghcr.io/aquasecurity/trivy-db`, with `mirror.gcr.io` as a fallback, and is not restored
     from a cache.
   - The gate refuses a database older than 24 hours. Steps run under `bash -eo pipefail`.
5. **Publish exactly the scanned bytes:** `oci-image.sh push` copies that index and its manifests with digests
   preserved (`skopeo copy --all --preserve-digests`). It publishes them under the candidate tag `sha-<commit>` only,
   then checks by digest that the registry serves the scanned index. Nothing is rebuilt and no digest is substituted.
6. **SBOM, attestations and signature:** the SPDX SBOM, the provenance and SBOM attestations, and the keyless Cosign
   signature are made for that digest.
7. **Chart:** packaged pinned to that digest, then published, attested and signed.
8. **Release tags:** `<version>` and `console-v<version>` are pointed at the same digest (`oci-image.sh promote`) and
   checked.
9. **Final check:** `publication-state.sh` must report `published` for that digest.

## Publication states and recovery

`publication-state.sh <version>` runs before the build and again at the end. A failed run writes its report to the job
summary.

| State | Meaning | What the workflow does |
|---|---|---|
| `fresh` | No image release tag and no chart. A candidate tag from an interrupted run may exist. | Builds, scans and publishes. The candidate tag is overwritten: it is not a release tag. |
| `resume` | The chart is published and pins an image signed by this workflow for this tag, but chart signing or the image release tags are incomplete. | Skips the build and finishes chart attestation, signing and tagging for exactly that image. |
| `published` | The chart and both image release tags point at the same signed image, and the chart is signed. | Refuses, as before ("already exists in GHCR"). |
| `inconsistent` | Anything else: a release tag without a chart, a chart that pins an unsigned image, or a tag serving a different image. | Refuses. |

Signatures count only when they come from this workflow, for this tag and this commit. A failure to read the
registry or to verify a signature, as opposed to finding no signature, stops the state check: the job then reports
that the state could not be determined, and a re-run is the remedy, never a clean-up. Cosign reports some transient
transparency-log failures as "no matching signatures", so re-run the job once before acting on an `inconsistent`
state.

So a failed or interrupted run is completed by **re-running the failed job**. Never move, delete or recreate the
signed release tag.

An `inconsistent` state needs a decision by the release owner, for example:
- delete the unsigned package version that carries the release tags (the Console 1.4.0 case), after preserving its
  metadata as evidence;
- or publish the fix as the next patch version.

## Qualification

`.github/workflows/qualify-release-pipeline.yaml` runs steps 2–4 on the real Console image. It then runs
`qualify-publication.sh` against a registry that exists only inside that job: publication, promotion and every state,
including interrupted runs, a tampered blob, a wrong digest, an unreachable registry and a stale database. It runs on
pushes to `qualify/release-pipeline` and `qualify/release-pipeline-*` with a read-only token, and publishes nothing.

Locally, `qualify-publication.sh <layouts> <digest> localhost:5000` runs the same checks against a disposable registry.
