# Recorded synthetic Pod evidence v1

The collector normalizes the bounded status of a reviewed synthetic Pod and binds it to the synthetic cluster UID, Namespace UID, Pod UID and opaque ResourceVersion. The manifest binds the tenant, environment, capture and import timestamps, collector identity, SPKI fingerprint, raw input digest and normalized payload digest.

The envelope uses the existing Console canonical JSON rules. Serialize to UTF-8 without a BOM, trailing newline or extra whitespace. Sort object member names by JavaScript UTF-16 code units, preserve array order and use JSON serialization for primitives. A verifier checks that the input bytes equal the re-serialized value, rejecting duplicate members and alternate encodings. The checked-in vectors include exact canonical strings and their SHA-256 digests.

The signature is unpadded base64url Ed25519 over the canonical UTF-8 encoding of the object containing only `schema` and `manifest`. The signed `payloadDigest` is SHA-256 over canonical `payload` bytes. Separately, the result's `envelopeDigest` is SHA-256 over the complete signed envelope. The trusted key and expected registry identity come from server composition. The JSON envelope cannot select its trust root.

The fixture collector signs local observations of its synthetic input at import time. It has no network collector or Kubernetes authority. Recorded investigation results use [InvestigationResult/v1alpha6](../../v1alpha6/investigation-result.schema.json). Result and evidence retrieval require the exact admitting authenticated Console session.
