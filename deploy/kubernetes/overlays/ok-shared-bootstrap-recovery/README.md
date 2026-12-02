# OK-shared bootstrap recovery profile

This is a deliberately explicit, reversible recovery profile for a controlled
maintenance window. It is not a startup fallback and must never be applied
automatically.

The checked-in overlay pins the released C1-R linux/amd64 child. The
post-recovery overlay pins the C1 linux/amd64 child. Their signed index
identities and child digests are recorded in `../expected-digests.json`.
Generate a new single-use manifest pair for every recovery:

```bash
node deploy/kubernetes/render-ok-shared-recovery.mjs \
  /secure/operator/path/ok-shared-recovery-<change-id>
```

The renderer refuses an existing output directory and generates distinct random
Bootstrap and post-recovery deployment epochs and authorization revisions. Do
not apply the template overlays directly. Do not reuse a generated manifest
pair in a later recovery.

The [bootstrap release verifier](../../../../docs/evidence/ok-170/maintenance-procedure.md#bootstrap-recovery-image-release)
checks each recorded index, platform mapping, build labels and provenance. Use
`verify-recovery-image.sh registry breakglass <C1-index-ref>` for C1. The
renderer requires the released record and matching amd64 Deployments.

`verify-recovery-image.sh local <rev>` validates the working tree’s record and overlay pins, then builds a clean archive of `<rev>`. This allows review of a staged release record before committing it; a released record must name that revision.

Offline checks prove the record is well-formed, distinct from the recorded break-glass image and that the unreleased sentinel blocks rendering. They do not prove which build an image is.
Bootstrap build identity (the `auth-mode=bootstrap` label, the GitHub build
attestation from publish-dev-image and the exact platform map) is established
only by `verify-recovery-image.sh registry bootstrap <C1-R-index-ref>` against
the release record, and its output is attached to the reviewed release PR.
The offline synthetic released fixture proves release-readiness of the tooling only.

## Rehearsal gate

1. Confirm operator custody of the approved bootstrap credential and announce
   the maintenance window.
2. Generate a new manifest pair. Record `recovery-evidence.json`, inspect both
   exact manifests, and do not continue if the digest or context differs.
3. Apply `bootstrap.yaml` with the approved kubeconfig and wait for 2/2
   readiness.
4. Verify the bootstrap route and that an old OIDC session is rejected.
5. Remove expired/outstanding rows from `ok_console.oidc_transactions` using the
   approved database operator procedure; never print credentials or tokens.
6. Apply `post-recovery.yaml`, wait for readiness, then prove the old session and
   transaction remain rejected and verify OIDC callback/session/logout before
   reopening access.

The repository records templates only. The generated files are single-use
operator artifacts and must not be committed. Record their non-secret epoch and
revision identifiers, timestamps, bounded database result, and browser/API
results in the OK-170 evidence.
