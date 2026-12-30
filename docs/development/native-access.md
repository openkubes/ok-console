# Native Access Enablement (ADR-046 amendment, two-role access)

Plugin-free Developer kubeconfigs from native, Secret-bound ServiceAccount tokens. The Console only issues and revokes credentials. `kubectl` talks to the cluster API directly, and Kubernetes RBAC stays authoritative.

The feature is optional and enabled per cluster. It is independent of the OIDC kubeconfig, the Local Access Gateway and OpenKubes provisioning.

From Console 1.4.0 a cluster can instead be onboarded from the Console (ADR-Platform-052 §16, `bff/nativeAccess/onboarding.mjs`): its profile is stored in `ok_console.native_cluster_profiles` and joins the file profiles in one live, validated set (`bff/nativeAccess/liveProfiles.mjs`) without a restart. See [../install/native-access-onboarding.md](../install/native-access-onboarding.md).

## Cluster side (platform administrator, GitOps)

Apply the reviewed cluster policy:
- the `openkubes-access` and `openkubes-system` namespaces;
- the issuer Role (anchors plus named Developer `serviceaccounts/token`);
- the issuer's own renewal Role;
- per-Developer ServiceAccounts and RoleBindings;
- default-deny NetworkPolicies;
- the four Fail/Deny ValidatingAdmissionPolicies.

The E1 qualification fixtures are in `openkubes/platform/access/pilot-byoh/`. Set `--service-account-max-token-expiration=24h` and `--service-account-extend-token-expiration=false` at cluster bootstrap. The Console never writes RBAC and never manages ServiceAccounts.

**Seed.** Mint the issuer's initial token with an explicit lifetime of at most one hour, then store it in a protected, read-only mount:

```sh
kubectl -n openkubes-system create token console-issuer --duration 1h
```

The Console renews its token when one third of its lifetime remains and keeps the latest one sealed in PostgreSQL (OK-269 Q3, migration 025: AES-256-GCM, key derived from the envelope keys, bound to environment, tenant, cluster and issuer identity; replaced only by a later-expiring token). It never writes the token back to the seed, logs it or returns it. On start it uses whichever of the mounted seed and the stored token expires later, so a restart, reschedule or `helm upgrade` within that token's lifetime recovers without a new seed. After a longer outage, or when the envelope keys changed, write a new seed: an unready issuer re-reads it every 30 seconds without a restart. Until then revocations are queued, and issued kubeconfigs keep working until they expire.

**Issued kubeconfigs.** One lifetime policy for every Native Access account (Super Admin and Developer): 600–3600 seconds, default 3600 (`lifetimeSeconds`). The access-setup issuer guard enforces the same one-hour maximum on the cluster (`expirationSeconds <= 3600`), so apply the current access setup before relying on it.

## Console side (owner-controlled configuration)

Add a `nativeIssuer` block to the cluster's entry in the kubeconfig access profiles file (`OK_CONSOLE_KUBECONFIG_PROFILES_FILE`). The entry keeps `routeId`, `clusterUid`, `apiServer` and `apiCa`. OIDC fields are optional when `nativeIssuer` is present.

The `routeId` must name the cluster's UID-pinned Pull route in the enrollment file. `clusterName` is optional; if set, it must equal that route's cluster name.

```json
{
  "routeId": "ok-e1-pull", "clusterUid": "<kube-system UID>", "apiServer": "https://<private API>:6443", "apiCa": "<PEM>",
  "nativeIssuer": {
    "enabled": true,
    "clusterName": "ok-e1",
    "enrollmentId": "<active enrollment intent ID>",
    "serviceAccount": { "name": "console-issuer", "uid": "<UID>" },
    "seedFile": "/run/secrets/openkubes-native/e1.token",
    "lifetimeSeconds": 3600,
    "accounts": [
      { "providerId": "installation-local", "subjectId": "<Console account ID>",
        "serviceAccount": { "name": "dev-a", "uid": "<UID>" }, "namespace": "app-a" }
    ]
  }
}
```

**Mapping record.** Each `accounts` entry is the explicit mapping: a stable Console subject (Local or OIDC) to an approved ServiceAccount name **and UID**. A ServiceAccount name, or a successful TokenRequest, is never a mapping.

**Enablement.** Native issuance requires all of the following:
- the same target checks as the OIDC kubeconfig: catalogue ownership, the active Pull enrollment with this `enrollmentId` and cluster UID, and a fresh verified observation;
- `enabled: true`;
- a ready issuer;
- an active account with the existing `clusters.read` (kubeconfig) permission;
- a mapping.

Without a mapping, the cluster page says *Not provisioned on this cluster*.

**Isolation.** Each enabled cluster gets its own issuer, with its own in-memory token, renewal timer and readiness. A cluster whose issuer is not ready fails closed for native issuance on that cluster only.

## Issuance and revocation

**Order of issuance:**
1. Journal the grant and its audit (state `Starting`) under the account fence.
2. Create the empty anchor `<sa>-cred-<grant>` and persist its UID.
3. Mint a TokenRequest bound to the anchor by name and UID (1 h by default and at most; one policy for Super Admins and Developers).
4. Pin the returned claims: ServiceAccount name and UID, anchor name and UID, audience and lifetime.
5. Re-verify the target (catalogue and fresh observation) and reauthorize the session. Then, inside the issuance transaction and under the account fence, recheck these with row locks:
   - the Local account's enabled state and authorization revision;
   - the exact active Pull enrollment, including its server certificate;
   - the session row.

   Commit `Issued` with its audit. Each authorization is therefore current at commit, and its withdrawal (deactivation, enrollment revocation or replacement, logout) is serialized with issuance. A withdrawal at any point before commit cancels delivery (`RevokePending`). The Console's native store role needs `UPDATE` on `ok_console.sessions` and `ok_console.cluster_enrollments` to take these row locks; the local development role has it.
6. Only then return the kubeconfig. It contains server, CA and token only.

**Revocation:**
- **Revoke and Revoke kubeconfigs, administrator revoke, and Local account deactivation:** these record a durable revocation intent (`RevokePending`).
- **Acknowledgement:** a revoke request answers `202` (queued). The credential list shows *Revocation pending*.
- **Reconciler:** every 15 s it deletes anchors by UID precondition, cluster by cluster. An unavailable cluster never blocks another. A grant becomes *Revoked* only when a UID-scoped DELETE answers `NotFound`, confirming the anchor is gone. An accepted DELETE stays pending until then.
- **Kubernetes propagation:** about 1–10 s. Already open watches may continue.
- **`CleanupRequired`** (shown as *Administrator cleanup required*): an administrator verifies the journaled anchor name and deletes the anchor by UID. The Console never mints for such a grant.
- **Interrupted issuance:** a grant still `Starting` after 5 minutes is recovered. With a known anchor UID it goes to `RevokePending`; without one, to `CleanupRequired`. The Console never mints from it and never deletes by name.
- **Lock order:** the Local account row first, then the native account fence. Local deactivation and administrator revoke use the same order.
- **External IdP changes** are not observed. Their tokens lapse at expiry (≤1 h).

**Containment:**

| Action | Effect |
|---|---|
| Remove the renewal RoleBinding | Stops renewal. Issuance continues for at most 1 h. |
| Set `enabled: false`, remove the issuer's bindings, and delete the exact `console-issuer` UID | Contains issuance. Issued credentials are **not** revoked. |
| Delete anchors, or recreate the affected Developer ServiceAccounts | Revokes Developer credentials |

Never re-enable issuance just to drain pending revocations.
