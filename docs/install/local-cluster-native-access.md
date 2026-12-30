# Native access for the Local Cluster

The **Local Cluster** is the cluster the Console runs on. The bundled observer discovers it automatically, and it
appears on the Clusters page without any registration. With native access, a local Super Admin can assign cluster
and namespace access on it to local and federated identities. Authorized users download personal kubeconfigs, and
administrators revoke access. These are the same capabilities, controls and audit as for a registered (Pull or
Outbound) cluster.

Nothing is registered for it, and you must not register it again. Its identity is its `kube-system` namespace UID,
pinned in the chart with `producer.clusterUid`. Every observation of the bundled observer is checked against that UID
over the chart's mutual TLS.

From Console 1.4.0 the Local Cluster can also be set up from **Users → Cluster access** with the onboarding script
([native-access-onboarding.md](native-access-onboarding.md)) instead of the profile described below. Use one of the
two, not both: a cluster has exactly one credential source.

## What you need

- Console chart 0.1.4 or later, with Local identity (for the Super Admin) and optionally OIDC for federated users.
- The bundled observer (`observer.enabled: true`, the default).
- Kubernetes 1.30 or later (the access setup uses ValidatingAdmissionPolicies).
- Your own cluster-admin credential for the one-time access setup. The Console never gets it.

## 1. Pin the Local Cluster

```sh
kubectl get namespace kube-system -o jsonpath='{.metadata.uid}'
```

Put the value into your values as `producer.clusterUid`. With the bundled observer, this pins the observer's cluster
identity; it doesn't enable an external Producer.

## 2. Apply the access setup (cluster owner)

This is the same access setup as for any native cluster (see [access-setup.md](access-setup.md)), applied to the
Local Cluster. Name the Console's namespace so that it is always protected:

```sh
node scripts/access-setup.mjs --console-namespace openkubes > access-setup.yaml
kubectl apply -f access-setup.yaml       # with your cluster-admin credential
```

Keep the protected namespace list (`--protected`) identical to the Console's own list. On the hosting cluster, that
list should include the namespaces of your platform services (for example the database operator, storage and
certificate management), not just the defaults.

**Full administration stays off** unless you render with `--super-admin-cluster-admin` *and* add `superAdmin` to the
profile (step 3). On the Local Cluster, cluster-admin includes the Console's own namespace, its Secrets and its
database credentials. Enable it only where that is intended.

## 3. Create the access Secret

The Secret holds `profiles.json` and the issuer and writer seed tokens:

```sh
NS=openkubes
ISSUER_UID=$(kubectl -n openkubes-system get sa console-issuer -o jsonpath='{.metadata.uid}')
WRITER_UID=$(kubectl -n openkubes-system get sa console-writer -o jsonpath='{.metadata.uid}')
AUD=https://kubernetes.default.svc.cluster.local
kubectl -n openkubes-system create token console-issuer --audience "$AUD" --duration 1h > issuer   # one-hour seeds:
kubectl -n openkubes-system create token console-writer --audience "$AUD" --duration 1h > writer   # the guard allows no longer
kubectl get configmap kube-root-ca.crt -n kube-system -o jsonpath='{.data.ca\.crt}' > api-ca.crt
```

`profiles.json` contains exactly one Local profile:

```json
[{
  "local": true,
  "clusterUid": "<kube-system UID, as producer.clusterUid>",
  "apiServer": "https://<API server address your users and the Console both reach>:6443",
  "apiCa": "<contents of api-ca.crt>",
  "nativeIssuer": {
    "enabled": true,
    "clusterName": "local",
    "serviceAccount": { "name": "console-issuer", "uid": "<ISSUER_UID>" },
    "seedFile": "/run/secrets/ok-console/access/issuer",
    "writer": { "serviceAccount": { "name": "console-writer", "uid": "<WRITER_UID>" },
                "seedFile": "/run/secrets/ok-console/access/writer" },
    "accounts": [],
    "lifetimeSeconds": 3600
  }
}]
```

- `clusterName` is the bundled observer's `observer.clusterName` (default `local`). The Clusters page shows the
  Local Cluster under that name.
- `apiServer` goes into every personal kubeconfig. It must be an address that your users reach (for example over
  VPN), that the Console pod reaches, and that the API server certificate covers. It is usually the API server's node
  or load-balancer address on port 6443. Use `https://kubernetes.default.svc:443` only if no user runs kubectl from
  outside the cluster.
- `lifetimeSeconds` is the personal kubeconfig lifetime, 600–3600 seconds.
- Add `"superAdmin": {"serviceAccount": {"name": "ok-super-admin", "uid": "<uid>"}}` only together with
  `--super-admin-cluster-admin` (step 2).
- `accounts` (GitOps mappings of `ok-dev-<name>` ServiceAccounts) is optional; Console assignments need none.

```sh
kubectl -n "$NS" create secret generic console-access \
  --from-file=profiles.json --from-file=issuer --from-file=writer
```

## 4. Install or upgrade the Console

```yaml
producer:
  clusterUid: <kube-system UID>
accessProfiles:
  existingSecret: console-access
replicaCount: 1                  # native access runs one Console process (the chart switches to Recreate)
networkPolicy:
  extraEgress:
    # Exactly the API server endpoint of step 3 on 6443: its address after Service translation, not node ranges.
    - to: [{ ipBlock: { cidr: <API server address>/32 } }]
      ports: [{ port: 6443, protocol: TCP }]
```

No `registration` is needed. Without `producer.clusterUid`, or without the bundled observer, the chart refuses
`accessProfiles` unless registration is enabled.

The upgrade restarts the single Console pod (Recreate), so plan a short interruption.

## 5. Day-to-day workflow

**Super Admin**
1. Sign in locally and open **Users**. The **Cluster access** panel (Super Admin only) lists the Local Cluster by its
   name (`local`) as *access management ready* once the writer is ready.
2. **Assign access** → a local user or federated identity → the Local Cluster → a namespace (or all non-protected
   namespaces) → **Viewer** or **Editor** → **Assign access**. The state turns *Applied* once the writer has created the user's ServiceAccount and
   RoleBinding. Editor is applied only in namespaces that enforce Pod Security `restricted`; elsewhere it shows
   *Skipped*. Protected namespaces are never offered.
3. To revoke, remove the assignment. The writer deletes the RoleBinding, and the user's ServiceAccount with its
   last assignment. Every kubeconfig issued for that ServiceAccount stops working at once.

**User (local or federated)**
1. Sign in (federated users through the identity provider, with its MFA). On the Local Cluster's page, **Download
   kubeconfig** issues a personal kubeconfig valid for the profile lifetime.
2. Store it privately and use it explicitly, for example `kubectl --kubeconfig ./local.kubeconfig get pods -n team`.
   `kubectl auth whoami` shows the Console-managed ServiceAccount, and access is exactly the assignment.
3. **Revoke kubeconfigs** on the same page ends your own kubeconfigs: the Console deletes their anchor Secrets, which
   ends the tokens.

Every issuance, revocation and withdrawal is audited per user and credential.

## Credential lifecycle

Every Local kubeconfig ends at its expiry (at most one hour) at the latest. It can also end earlier:

| Event | Effect |
|---|---|
| User revokes their kubeconfigs, or an administrator revokes a user's kubeconfig | Revoked: the Console deletes the anchor Secret, which ends the token. |
| Administrator removes the assignment | The writer deletes the RoleBinding, and the ServiceAccount with its last assignment, which ends every token issued for it. |
| Local account disabled | Every native kubeconfig of the account is queued for revocation. |
| Signed out, session ended, role or MFA policy no longer met | No new kubeconfig. Issued ones keep working until their expiry unless revoked. |
| Profile disabled (`enabled: false`) or removed | At the next start, every live Local kubeconfig is queued for revocation and no new one is issued. Without an issuer, queued anchors can't be deleted by the Console: the tokens end at their expiry. To end them at once, delete the Console-managed ServiceAccounts in `openkubes-access`. |
| `producer.clusterUid` changes (for example after the hosting cluster was rebuilt and re-pinned) | Kubeconfigs issued for the previous UID are queued for revocation at the next start and on every reconcile pass. Tokens of a rebuilt cluster can't authenticate against the new one in any case. |
| Hosting cluster replaced but not re-pinned | The observer's UID no longer matches the pin, so the Console refuses the observation and issues nothing until you update the pin, which then withdraws the old credentials as above. |

Registered clusters keep their own rule: their kubeconfigs are withdrawn when their registration is revoked, replaced
or re-pinned. A Local kubeconfig is never withdrawn by that rule, and a registered cluster's never by the Local one.

## Troubleshooting

- **The Local Cluster isn't listed under Cluster access:** the Secret has no Local profile, the profile's
  `clusterUid` differs from `producer.clusterUid` (the Console then refuses to start), or `enabled` is false.
- **Download kubeconfig answers "temporarily unavailable":** the issuer is starting or its seed expired (write a new
  one-hour seed into the Secret; the issuer re-reads it every 30 seconds), or the observation isn't current.
- **Assignments stay Pending:** the writer isn't ready (seed) or can't reach `apiServer` (egress rule).
