# Access setup for cluster owners

Registering a cluster (Pull or Outbound) installs only the read-only Producer. Developer access through the Console
and full administration for the tenant's Super Admins need a separate, explicit **access setup** that you, the cluster
owner, apply with your own credentials (ADR-046 amendment *final access model*). It is identical for Pull and Outbound
registrations, and for the Local Cluster the Console runs on ([local-cluster-native-access.md](local-cluster-native-access.md)),
which needs no registration.

From Console 1.4.0 the usual way is the **onboarding script** the Console generates for each cluster: it checks the
cluster, applies this access setup and hands the Console its credentials for a Super Admin to approve
([native-access-onboarding.md](native-access-onboarding.md)). Rendering and applying it by hand, as below, stays
supported for clusters configured through the profile file.

## Render and apply

```sh
# From an OpenKubes Console checkout (Node.js 22):
node scripts/access-setup.mjs > access-setup.yaml            # Developer access only
node scripts/access-setup.mjs --super-admin-cluster-admin > access-setup.yaml   # plus full Super Admin administration
kubectl apply -f access-setup.yaml                            # with your cluster-admin credential
```

Options: `--protected kube-system,kube-public,…,openkubes-*` (must match the Console's `OK_CONSOLE_PROTECTED_NAMESPACES`;
entries ending in `*` are prefixes), `--console-namespace <ns>` (the Console's own namespace, always protected) and
`--audience <aud>` (the API server's token audience when it is not `https://kubernetes.default.svc.cluster.local`;
check with `kubectl create token default -n kube-public` and read the token's `aud` claim).
The output is a stream of JSON documents, which `kubectl` reads like YAML. Review it before applying.

Then give the Console the issuer and writer identities (their ServiceAccount UIDs and one-hour seed tokens) through
its kubeconfig profile, as for any native cluster (`nativeIssuer`, `nativeIssuer.writer`, and with the switch
`nativeIssuer.superAdmin`).

## What it grants

| Object | Grants |
|---|---|
| `openkubes-system/console-issuer` | Create anchor Secrets and Secret-bound tokens for ServiceAccounts in `openkubes-access`; renew its own token; `create localsubjectaccessreviews` in every namespace (yes/no questions about mapped identities, no object access). |
| `openkubes-system/console-writer` | Create/delete ServiceAccounts in `openkubes-access`; create/delete RoleBindings in any namespace, `bind` only `openkubes-access-viewer`, `openkubes-access-editor` and (from Console 1.5.0) `openkubes-access-cluster-viewer`; create/delete ClusterRoleBindings, admitted by the writer guard only to `openkubes-access-cluster-viewer`; read namespaces, RoleBindings and ClusterRoleBindings (to report where Editor is unsafe); `get` by name, read-only, on the access setup's own objects (its ClusterRoles, ClusterRoleBindings, Roles, RoleBindings, the issuer and writer ServiceAccounts and the admission policies), so the Console can report a changed setup. No Role/ClusterRole writes, no `escalate`, never `cluster-admin`. |
| `ClusterRole openkubes-access-viewer` | get/list/watch on pods, pods/log, deployments, replicasets, statefulsets, daemonsets, services, jobs, cronjobs, PVCs, events, configmaps, ingresses, HPAs, quotas, limit ranges, KubeVirt VirtualMachines. No Secrets, exec, attach, port-forward or RBAC. |
| `ClusterRole openkubes-access-editor` | Viewer plus get/list/watch/create/update/patch/delete on workloads (deployments, statefulsets, daemonsets, replicasets, jobs, cronjobs), pods, services, configmaps, Secrets and HPAs, and the scale subresources. PVCs and ingresses stay read-only: a PVC can claim a pre-provisioned PersistentVolume by name, and ingress annotations are inputs to cluster-wide ingress controllers. Together: ordinary `kubectl apply/edit/patch/scale/rollout restart/delete`. Never RBAC, ServiceAccounts, namespaces, CRDs, exec/attach/port-forward/ephemeral containers, endpoints or platform controllers (Argo CD, Flux, Crossplane, cert-manager). |
| `ClusterRole openkubes-access-cluster-viewer` (Console 1.5.0) | Read-only, cluster-wide, for all-namespaces assignments: get/list/watch on namespaces, nodes, PersistentVolumes, StorageClasses and the Viewer kinds in every namespace (pods, services, events, PVCs, quotas, limit ranges, ServiceAccount objects, workloads, jobs, ingresses, network policies, HPAs, PDBs), so `kubectl get pods -A` and `kubectl get namespaces` work. **No Secrets, ConfigMaps, pod logs or KubeVirt VirtualMachines** (those stay readable only in eligible namespaces through the namespace presets), no write verb, no exec, no RBAC objects. |
| `ValidatingAdmissionPolicy openkubes-access-writer-guard` | Whatever RBAC allows, the writer may only create Console-labelled `ok-dev-*` ServiceAccounts in `openkubes-access`, Console-labelled RoleBindings of exactly one such ServiceAccount to a preset (never in a protected namespace, Editor only where the namespace enforces Pod Security `restricted`), and Console-labelled ClusterRoleBindings of exactly one such ServiceAccount to `openkubes-access-cluster-viewer` (created or deleted; any other ClusterRoleBinding is refused, including deletion of yours). Never UPDATE. |
| `ValidatingAdmissionPolicy openkubes-access-preset-guard` | Whoever writes: a preset RoleBinding never lands in a protected namespace, and Editor only where Pod Security `restricted` is enforced. |
| `ValidatingAdmissionPolicy openkubes-access-developer-workloads` | For requests by Console-managed Developer identities (`system:serviceaccount:openkubes-access:ok-dev-*`): Pods and workload templates run as the namespace `default` ServiceAccount or one you list as developer-usable; no projected ServiceAccount token for a custom audience unless the ServiceAccount is usable (the default-audience token Kubernetes injects, as with automounting, is allowed); no `spec.externalIPs` on Services; no ServiceAccount token Secrets. Every such write is re-checked against the namespace: never in a protected namespace, only where Pod Security `restricted` is enforced (a relabelled namespace is fenced at once). |
| `ValidatingAdmissionPolicy openkubes-issuer-token-guard` | Every token for `openkubes-system/console-issuer` or `console-writer`, whoever requests it (your seed, the Console's self-renewal), carries exactly the API audience (or the `--audience` value) and lives at most one hour. |
| `ValidatingAdmissionPolicy openkubes-access-issuer-guard` | For the issuer's own requests in `openkubes-access`: tokens only for Console ServiceAccounts (`ok-dev-*`, `ok-super-admin`), with exactly the API audience, at most one hour, and bound to that ServiceAccount's anchor Secret (`<serviceaccount>-cred-<32 hex>`; Kubernetes checks the anchor's UID). Secrets only as empty Opaque anchors of that shape, created and deleted, never updated. A leaked issuer credential therefore cannot mint unbound, long-lived or foreign tokens. File-mapped (GitOps) Developer ServiceAccounts in `nativeIssuer.accounts` must therefore be named `ok-dev-<name>` (not the Console's own `ok-dev-<12 hex>` shape); the Console refuses other names at startup, and the developer-workloads guard covers them too. |
| `ValidatingAdmissionPolicy openkubes-access-no-token-secrets` | Whoever writes: no ServiceAccount token Secret (a non-expiring legacy token) in `openkubes-access`. |
| Optional: `ClusterRoleBinding openkubes-super-admin` | Only with `--super-admin-cluster-admin`: `cluster-admin` for `openkubes-access/ok-super-admin`. Every enabled Super Admin of the tenant then downloads a native kubeconfig for that ServiceAccount (each issuance audited per user and grant). The Console's writer can never create or change this binding. |

All policies are fail-closed (`failurePolicy: Fail`, `validationActions: [Deny]`) and need Kubernetes 1.30 or later.

## All namespaces and cluster-wide read (Console 1.5.0)

An assignment for **all namespaces** (Viewer or Editor) gets, besides its RoleBindings in every eligible namespace, one
ClusterRoleBinding of the person's ServiceAccount to the read-only `openkubes-access-cluster-viewer`. The person can then
list pods and the other Viewer kinds across every namespace, protected ones included, and read namespaces, nodes,
PersistentVolumes and StorageClasses. Writes (Editor), Secrets, ConfigMaps, pod logs and KubeVirt VirtualMachines stay
limited to eligible namespaces. The binding goes with the assignment.

**What cluster-wide read reveals.** Kubernetes RBAC grants read access to whole objects; it cannot hide single fields.
Whoever may read pods and workloads in a namespace reads their complete specifications, including literal environment
values, command-line arguments and annotations. Cluster-wide read extends this to every namespace, protected ones
included. Keep credentials in Secrets (referenced with `secretKeyRef`, `envFrom.secretRef` or mounted volumes), never as
literal values in pod or workload specifications, and assign all namespaces only to people who may see every workload
specification on the cluster. VirtualMachines are excluded because their cloud-init user data often carries credentials.

Clusters onboarded with an earlier Console keep working as before: their all-namespaces assignments cover eligible
namespaces only, and the Console shows *Cluster-wide read needs the current access setup*. To enable cluster-wide read,
apply the current access setup on that cluster: for a Console-managed cluster, **Renew** it (the onboarding script
applies the updated setup); for a profile-file cluster, render it with the installation's protected list and apply it
as above (`kubectl apply` updates the writer role and guard and adds the cluster viewer; nothing else changes). Existing
assignments receive cluster-wide read at the next reconcile, within a minute.

The writer may create and delete ClusterRoleBindings only because its guard confines them to Console bindings of one
Console ServiceAccount to the cluster viewer. The Console therefore offers cluster-wide read only while the cluster
viewer, the writer guard and its binding are exactly as rendered; otherwise it shows *changed outside the Console*
and removes the bindings it made.

### Rolling back below Console 1.5.0 (rollback acceptance gate)

Console versions before 1.5.0 neither show nor remove the cluster-wide read bindings. A binding left in place keeps
granting cluster-wide read after its assignment is removed, and a person assigned again later (even to one namespace)
receives it back, because their ServiceAccount gets the same name. A rollback below 1.5.0 is therefore complete only
when every cluster with Native Access has passed this gate:

1. **Freeze assignment changes.** Tell the Super Admins not to create, change or remove Cluster access assignments until
   step 4 is done.
2. **Roll the Console back.** Do not delete the bindings before this step: while Console 1.5.0 is running, it
   re-creates the bindings of live assignments within a minute.
   - `helm rollback RELEASE REVISION` works only while Helm still keeps the earlier revision (by default the last 10;
     check with `helm history RELEASE`).
   - If that revision is no longer kept, upgrade to the earlier chart with the values of the earlier installation. This
     is the supported path, and it works whether or not the revision is kept:

     ```bash
     helm upgrade RELEASE oci://ghcr.io/openkubes/charts/ok-console --version 1.4.1 --namespace NAMESPACE \
       -f values-1.4.1.yaml --wait
     ```

     Save that file before upgrading to 1.5.0 (`helm get values RELEASE --namespace NAMESPACE -o yaml >
     values-1.4.1.yaml`). Without it, use the current `helm get values` output: 1.4.1 ignores settings it does not
     know, such as `objectStorage`.
   - Database migration 038 stays in place and earlier versions ignore it; nothing needs to be removed.
3. **On each cluster, as its owner,** delete the bindings and check that none is left and no Console ServiceAccount can
   list pods across namespaces:

   ```bash
   kubectl delete clusterrolebinding -l access.openkubes.io/managed-by=console
   kubectl get clusterrolebinding -l access.openkubes.io/managed-by=console   # expect: No resources found
   for sa in $(kubectl -n openkubes-access get serviceaccounts -o name | sed -n 's|^serviceaccount/\(ok-dev-.*\)|\1|p'); do
     printf '%s ' "$sa"; kubectl auth can-i list pods --all-namespaces --as="system:serviceaccount:openkubes-access:$sa"
   done                                                                        # expect: no for every line
   ```

4. **Accept the rollback** only when every cluster passed step 3. Then lift the freeze. All-namespaces assignments now
   cover eligible namespaces only, as in the earlier version.

The access setup itself (cluster viewer, writer role and guard) can stay: without bindings the cluster viewer grants
nothing, and rolling forward to 1.5.0 later reuses it. After rolling forward, existing all-namespaces assignments receive
cluster-wide read again at the next reconcile.

## Full administration for Super Admins (the switch)

- **On:** render with `--super-admin-cluster-admin`, apply, and add `nativeIssuer.superAdmin { serviceAccount: { name:
  ok-super-admin, uid } }` to the Console profile. The Console's Users page then shows *Full administration: enabled
  by cluster owner* for the cluster.
- **Off:** `kubectl delete clusterrolebinding openkubes-super-admin` and `kubectl -n openkubes-access delete
  serviceaccount ok-super-admin` (deleting the ServiceAccount ends every kubeconfig issued for it), and remove
  `superAdmin` from the profile. Super Admins then get access like Developers, by assigning themselves Editor.
  For a Console-managed cluster (1.4.0), renew its credentials without full administration instead of editing a profile.
- **One person:** removing the Super Admin role from a Local user (or disabling the user) withdraws at once the
  full-administration kubeconfigs already issued to them; their own Cluster access kubeconfigs stay valid.
- Enabling the switch makes the Console issuer able to mint cluster-admin tokens for the tenant's Super Admins. Enable it
  only where that is intended.

## Preconditions for Editor namespaces

Editor is namespace-wide trust: an Editor can read the namespace's Secrets and run workloads there. The access setup
keeps that trust inside the namespace only when:

1. The namespace enforces Pod Security **restricted** (`pod-security.kubernetes.io/enforce: restricted`). The writer
   guard refuses Editor elsewhere, and the Console lists such namespaces as *Skipped*.
2. **No ServiceAccount of the namespace holds RBAC bindings**, except those you list as developer-usable (item 4).
   That means no RoleBinding or ClusterRoleBinding to the ServiceAccount, to `User system:serviceaccount:<namespace>:<name>`,
   or to the group `system:serviceaccounts:<namespace>` (that group always counts). Developer workloads run as the
   `default` ServiceAccount. The Console checks this and skips Editor where it does not hold
   (*service-account-has-grants*).
3. **No long-lived ServiceAccount token Secrets** exist in the namespace (the default since Kubernetes 1.24; cleaned up
   since 1.29). Developers cannot create new ones (the Developer-workload guard refuses them).
4. Other ServiceAccounts a Developer workload may use are listed by you, the owner, in the namespace annotation
   `access.openkubes.io/developer-usable-serviceaccounts: "builder,runner"`. A ValidatingAdmissionPolicy cannot read
   ServiceAccount objects, so the list lives on the namespace, which neither preset can change. Grant such a
   ServiceAccount only rights you would give the Developer directly.

## Protected namespaces

Never Developer assignment targets, at either level: `kube-system`, `kube-public`, `kube-node-lease`, `openkubes-*`,
`argocd`, `flux-system`, `crossplane-system`, `cert-manager` and the Console namespace, unless the installation
configures another list. The list limits Developer assignments only; Super Admins with the switch administer every
namespace through your `cluster-admin` binding.
