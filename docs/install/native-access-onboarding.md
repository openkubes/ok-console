# Native Access on every cluster (Console 1.4.0)

Native Access gives a user a short-lived kubeconfig for a cluster, limited to what a Super Admin assigned under
**Users → Cluster access**. Kubernetes RBAC stays the authority. From Console 1.4.0 every activated cluster (the
Local Cluster, Pull and Outbound registrations) can be set up from the Console, without editing a profile file or
restarting the Console. The design is recorded in ADR-Platform-052 §16.

## Readiness

**Users → Cluster access** lists every activated cluster with one state, the reason and the next step:

| State | Meaning |
|---|---|
| Ready | Assignments, kubeconfigs and removals work on this cluster. |
| Not set up | No credentials for this cluster yet. A Super Admin starts the onboarding. |
| Waiting for approval | The cluster owner ran the script; a Super Admin reviews and approves or rejects. |
| Degraded | Something prevents Native Access: unreachable or untrusted API server, expired, invalid or rejected credentials, a cluster UID mismatch, an inactive registration, or *Disabling*. The reason is shown. |

Each row also shows where the credentials come from: *managed by the Console* or *from the profile file*.

## Requirements

- Kubernetes 1.30 or later on the target (ValidatingAdmissionPolicy).
- **The Console reaches the cluster's API server directly.** The operator allows that egress, for example with
  `networkPolicy.extraEgress` in the Helm values. The Console never changes network policy; readiness names the API
  server when it is unreachable. A proxy over the Outbound connection is planned, not part of 1.4.0.
- **The cluster owner reaches the Console URL** from where they run `kubectl`; the script submits there.
- **One Console replica** (as for all Native Access): the owner's one-hour tokens are held in memory until approval.
- A Local Super Admin with an authenticator (recommended) or password to confirm the steps.

## Set up a cluster

1. **Start.** A Super Admin selects **Set up Native Access on &lt;cluster&gt;** and confirms with their password (and
   authenticator code, if enrolled). Optionally they set the API server's token audience (default
   `https://kubernetes.default.svc.cluster.local`) and ask the owner to enable full administration for Super Admins.
2. **The Console shows a script once.** It contains a single-use code, valid 30 minutes. Only a hash of the code is
   stored. Give the script to the cluster owner. Starting again replaces nothing: reject the open request first.
3. **The owner reviews and runs the script** with their own `kubectl` credential:
   - it refuses to run against any cluster other than the registered one (it compares the `kube-system` UID);
   - it checks that the API server issues tokens for the chosen audience;
   - it applies the access setup ([access-setup.md](access-setup.md));
   - it creates one-hour tokens for the Console's issuer and writer and submits them, with the API server URL and CA,
     to the Console. The code and the tokens never appear on a command line.

   `API_SERVER=https://…` and `API_CA_FILE=…` override the URL and CA the Console should use, for example when the
   Console reaches the API server under another name than `kubectl` does. `CONSOLE_CA_FILE=…` names the CA to trust for the
   Console's own HTTPS certificate when it comes from a private CA. When the Console refuses the submission, the script
   prints the reason.
4. **The Console verifies the submission** before storing anything. It refuses, and shows the reason, when:
   - token claims do not match the issuer and writer ServiceAccounts, carry another audience, live longer than one
     hour or have less than 45 minutes left;
   - the tokens do not authenticate at the API server over the submitted CA;
   - the cluster is not the registered one;
   - an identity holds more than the access setup grants (for example a leftover `cluster-admin` binding);
   - the access setup objects differ from what the Console expects;
   - the API server is unreachable.
   A refused code is used up; the Super Admin starts again.
5. **A Super Admin approves** with password and authenticator code. The review shows the API server, the CA
   fingerprint (SHA-256), the audience, the ServiceAccount UIDs, the checks that passed and, on renewal, what changed.
   Approval first renews both identities once from the owner's tokens and seals the renewed tokens. Only if both
   renewals succeed is the cluster activated, immediately and without a restart. From then on the cluster depends only
   on the Console's own renewals; the owner's tokens are discarded.

The approval must happen within 30 minutes of the submission and while the owner's tokens have at least 10 minutes
left. A Console restart before approval discards the owner's tokens: the request then shows *submission lost* and
the Super Admin starts again.

## Credential lifecycle

| Credential | Held by | Lifetime | Stored |
|---|---|---|---|
| Onboarding code | Super Admin → owner | 30 minutes, single use | hash only |
| Owner's tokens (issuer, writer) | script → Console | ≤ 1 hour | Console memory only, never stored |
| Issuer and writer tokens | Console | ≤ 1 hour, renewed at 2/3 of their lifetime | sealed in PostgreSQL |
| User kubeconfig tokens | user | ≤ 1 hour, bound to an anchor Secret | never |

- **Renewal** is automatic while the Console runs and reaches the API server.
- **Expiration.** If the Console is stopped or the API server is unreachable for longer than the remaining lifetime
  (about 20 minutes after the last renewal), the cluster turns *Degraded: credentials expired*. Kubeconfig issuance
  stops and removals stay pending. There is no long-lived credential to fall back on.
- **Recovery and rotation: Renew.** A Super Admin selects **Renew credentials of &lt;cluster&gt;** and the owner runs the
  new script. Renew also rotates: new ServiceAccounts, a new API server, CA or audience are shown as changes before
  approval. User assignments are not affected.
- **Full administration on or off: Renew.** Renew sets the full-administration switch again; the form starts from the
  cluster's current setting and warns before removing it. With it off, the script
  removes the binding `openkubes-super-admin` and the ServiceAccount `openkubes-access/ok-super-admin` from an earlier
  setup, which ends every full-administration kubeconfig at once; the Console refuses a submission while either still
  exists (`super-admin-present`).
- **The owner's one-hour tokens** are discarded by the Console at approval, but Kubernetes accepts them until they
  expire (at most one hour after the script ran). Keep the script's machine private until then, or delete and recreate
  `console-issuer` and `console-writer` and Renew.
- A restart, upgrade or rollback within the token lifetime needs nothing: the Console restores its tokens. An Outbound
  cluster becomes current again with its Producer's next delivery, up to about a minute after the restart; until
  then a kubeconfig request answers *temporarily unavailable* and can be retried.
- A lost or changed key file (`keys.json`) or a database restored from backup needs *Renew*.
- **The owner can always cut the Console off** by deleting the `console-issuer` or `console-writer` ServiceAccount
  in `openkubes-system`, or namespace `openkubes-access`.
- The Console compares the access setup with the one it renders at every submission (setup and Renew), including any
  selector, exclusion or match condition that would narrow an admission guard. It does not watch the setup between
  submissions: after changing it by hand, run Renew.

## Removing access: requested, pending, confirmed

| Shown as | Meaning |
|---|---|
| Removal requested | Recorded with who and when. The Console no longer grants this access or issues kubeconfigs for it. |
| Removal requested, not confirmed | Kubernetes has not confirmed the removal yet; the reason is shown (writer not ready, cluster unreachable, deletion unconfirmed). Kubeconfigs issued earlier stay valid until they expire (at most one hour) unless the owner deletes the ServiceAccount. **Retry removal** tries again; the Console also retries on its own. |
| Removed | Kubernetes confirmed every binding (and the ServiceAccount, when nothing else uses it) is gone. |

The Console never reports a removal as done without that confirmation.

**Disable Native Access on &lt;cluster&gt;** (Super Admin, with password and authenticator code) requests removal of every
assignment and kubeconfig on the cluster and stops issuance at once. The cluster shows *Disabling* until every removal
is confirmed, then *Not set up*. The issuer and writer stay only to confirm the removals. The owner can then delete the
access setup. A kubeconfig shown as *Administrator cleanup required* (the Console could not tell whether its anchor
was created) is never counted as removed, so it keeps the cluster *Disabling*: an administrator verifies the journaled
anchor name and deletes the anchor by UID, as described in the
[development notes](../development/native-access.md).

## Who can get access

- **Local users** and **single sign-on users**. A single sign-on user is bound to their identity provider, issuer and
  subject, never to an email address or username: renaming a user or reusing an email address does not move access.
- A single sign-on user with Cluster access but no Console access signs in to a page that shows only their own
  clusters and kubeconfig downloads.
- A single sign-on user who gets their first Cluster access while signed in signs in again before downloading a
  kubeconfig; removing access applies at once.
- **Several clusters at once.** An assignment can name several clusters explicitly (up to 20). Each cluster is applied
  and reported on its own; there is no "all clusters" for Cluster access.

## What Editor allows

Editor is unchanged from earlier releases (see [access-setup.md](access-setup.md)). Two consequences to keep in mind:

- **Secrets.** An Editor reads and writes every Secret in the namespaces they hold, including credentials of other
  applications there. Give Editor only where the user may hold those credentials, or keep such Secrets in another
  namespace.
- **Inputs of controllers.** An Editor can change ConfigMaps, Secrets and labels that controllers in the namespace
  read (for example application configuration, or Secrets a controller syncs elsewhere). The guards keep Editor away
  from RBAC, ServiceAccounts, cluster scope and platform controllers' namespaces, but a namespaced controller that
  acts on such input with wider rights acts for the Editor. Review namespaces with such controllers before granting
  Editor.

## Profile files and existing installations

- Clusters configured in the kubeconfig profile file (`accessProfiles.existingSecret`) keep working unchanged. Their
  readiness shows *from the profile file*; the Console does not offer onboarding for them. One cluster has exactly one
  credential source.
- Existing assignments and kubeconfigs keep working. Single sign-on assignments made earlier keep matching the
  `subjects.json` entry, as in 1.3.0, until the first 1.4.0 assignment for that person on the cluster: it binds them to
  the person's subject (recorded in the audit), and from then on they never follow the entry. Before pointing a
  `subjects.json` entry at another person, remove its access; while the earlier person still has access on a cluster,
  a new assignment for the entry is refused there (*This user entry now belongs to another person*). The binding
  cannot tell who held a pre-1.4.0 record: if an entry was pointed at another person **before** the first 1.4.0
  assignment, remove the entry's earlier access on each cluster before assigning again. The mandatory upgrade
  preflight (`files/upgrade/preflight-1.4.0.sh` in the chart, see the chart README) lists every such record before an
  upgrade from 1.3.0 or earlier, and the chart refuses that upgrade until it is confirmed.
- **Rolling back to 1.3.0** leaves the new tables (migrations 036 and 037) in place. 1.3.0 ignores Console-managed
  credentials, so clusters set up from the Console have no Native Access until rolling forward again; profile-file
  clusters keep working. 1.3.0 ignores the subject binding of records created by 1.4.0, and refuses (as *already
  assigned*) a new single sign-on assignment that would share a ServiceAccount with such a record. Removals that were
  requested but not confirmed are not counted as access by 1.3.0 and are
  completed after rolling forward. Do not drop the tables.
