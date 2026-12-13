# Recorded synthetic Pod evidence v2

Version 2 signs the explicit canonicalization identifier together with the envelope schema and manifest. The signed bytes are the canonical encoding of `{schema, canonicalization, manifest}`. The normalized payload is bound by the manifest's SHA-256. The complete envelope hash covers the signature as well. `okai-canonical-json/v1` uses the [existing Console canonicalization rules](../v1/README.md), with independent serialization test vectors for both versions.

The registry fixes the capture time and resource identity for each approved document. The signed import time associates an envelope with one launch. The BFF requires an active, launch-scoped Ed25519 public key, permitted environment and tenant, matching schema and canonicalization, and a current import time. The evidence envelope cannot set its own trust root. The synthetic signer has no access to operator keys or cluster authority.

Recorded results use [InvestigationResult/v1alpha7](../../v1alpha7/investigation-result.schema.json) and report the envelope version and signer scope. Historical v1 envelopes and v1alpha6 results retain their original definitions.
