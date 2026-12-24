# Local Kubernetes access gateway

The opt-in gateway enables one ordinary Local operator to download a kubeconfig for one Outbound-connected workload cluster. The file contains a revocable bearer token for the installation's gateway only, valid for the installation's credential lifetime (default 30 days, OK-261). Kubernetes enforces the named operator's pod permissions in one namespace. The existing federated kubelogin download remains available through PR #223.

The supported Local login for this build is the existing HTTPS loopback development mode. Apply the steps below in a disposable qualification environment. Shared DEV and public production exposure require separate, approved Local authentication and deployment qualification.

## Ownership and provisioning

Confirm the installation, environment, tenant and active enrollment in the existing Console catalogue. For an external cluster, obtain the cluster owner's explicit delegation before creating an Access Capability. Read the `kube-system` Namespace UID, endpoint, serving CA and leaf fingerprint through the owner's TLS-verified target context. Compare the UID to the active Outbound enrollment and retain the independent identity evidence and owner authorization. An enrolled Producer can supply fresh evidence and cannot issue or use gateway credentials.

Apply `bff/security/postgres/011_local_gateway.sql` and then `013_local_gateway_credentials.sql` as the existing database migration owner. Grant the separately owned Console runtime role `SELECT, INSERT, UPDATE` on `ok_console.local_gateway_credentials`, `SELECT` on `ok_identity.accounts` and `ok_identity.state`, and only `INSERT` on `ok_console.local_gateway_audit`. Retain the existing session and enrollment grants. Since OK-261, credentials are independent of browser sessions; the session-bound `local_gateway_tokens` table from 011 is no longer used. Retain the append-only audit through the installation's existing PostgreSQL backup and evidence policy.

Provision a dedicated gateway ServiceAccount on the target using the established target RBAC/configuration path. Its only explicit privilege is a ClusterRole granting `impersonate` on the core `users` resource with exactly one `resourceNames` entry. Bind that role only to the gateway ServiceAccount. Bind the same exact user to an explicit namespace Role with `get` and `list` on core `pods`. Configure no group impersonation or direct workload permissions on the gateway ServiceAccount. Check effective privilege and audit using the runbook in `scripts/ok258-lab/run.py`.

Render the reviewable ServiceAccount, ClusterRole, ClusterRoleBinding, Role and RoleBinding from the reviewed profile:

```sh
node deploy/kubernetes/ok258-access-rbac.mjs /absolute/path/to/access-profile.json > reviewed-access-rbac.json
```

Rendering makes no cluster request. It uses `kubernetesUser(profile, profile.operator)` in `access-gateway/profile.mjs`. Its input is the installation, environment, tenant and Kubernetes UID plus verified issuer and immutable subject. Those values must match the installed role bindings. The initial issuer is `installation-local` and the subject is the ordinary Local account UUID.

## Installation settings

Mount one owner-approved JSON profile read-only and set `OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE` to its absolute path. Its exact fields are shown below. Values are examples only.

```json
{
  "installationId": "dev-console",
  "environmentId": "dev",
  "tenantId": "platform",
  "clusterName": "dev-workload",
  "routeId": "dev-workload",
  "namespace": "access-qualification",
  "clusterUid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "enrollmentId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "ownerApproval": "OK-258/owner-approval-1",
  "operator": { "issuer": "installation-local", "subject": "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
  "apiOrigin": "https://api.dev-workload.example:6443",
  "apiCaFile": "/run/secrets/access/api-ca.pem",
  "apiLeafSha256": "<64 lowercase hex characters>",
  "credentialFile": "/run/secrets/access/gateway.token",
  "credentialSubject": "system:serviceaccount:access-qualification:openkubes-gateway",
  "credentialAudience": "https://kubernetes.default.svc.cluster.local"
}
```

Set `OK_CONSOLE_LOCAL_GATEWAY_PORT` to a separate loopback port and `OK_CONSOLE_LOCAL_GATEWAY_CA_FILE` to the public CA bundle that validates the existing Local HTTPS serving certificate. The gateway reuses that serving TLS pair on its own listener. The forwarding child opens only the scoped target token file and uses the pinned target TLS origin. Supply a short-lived, single-audience TokenRequest credential for the stated ServiceAccount with an issued lifetime of at most one hour. The worker renews this credential automatically (OK-261): once a third of its lifetime remains, it requests a new one-hour TokenRequest for its own ServiceAccount over the pinned target TLS, keeps it in memory and writes it back to the file when the file is writable. The rendered RBAC adds a Role that permits only `create` on `serviceaccounts/token` for this ServiceAccount. Renewal never extends user authorization; deleting the ServiceAccount or its renewal binding stops it and invalidates every worker token. A projected token is suitable when the forwarding runtime and target share a qualified service account projection boundary. Keep this credential out of Helm values, logs, browser storage and environment variables. A target TLS leaf change requires re-verification of the endpoint and cluster identity and a new reviewed profile.

On the workstation, sign into Console, open the enabled cluster, select **Get kubeconfig** and, under **Local Gateway access**, **Download kubeconfig** (or **Copy kubeconfig**). Store the file with mode `0600`. Run `kubectl --kubeconfig ./dev-workload.kubeconfig get pods`. The kubeconfig defaults to the approved namespace. **Credential lifetime (OK-261).** Downloading requires a signed-in Local session; the credential in the file is then independent of that session. It is valid for the installation's credential lifetime (default **30 days**, or *Never expires*, set by a Super Admin on the Users page), also after logout or a Console restart. **Multiple credentials (OK-262).** Each download or copy adds an independent credential; earlier credentials keep working. The BFF accepts an optional label (`X-Credential-Label`); the cluster page does not set one. A Super Admin caps the active credentials per user and cluster on the Users page (default 5, 1–20); at the cap the download is refused until one is revoked, and lowering the cap revokes nothing. Each credential records its last use (at most once a minute). Apply `016_multiple_credentials.sql`. Select **Revoke kubeconfigs** on the cluster page to revoke every credential explicitly, including credentials issued under earlier access-profile revisions. A revocation and its audit record commit together; if durable audit is unavailable nothing is revoked and the request fails (503). Store a downloaded file with mode `0600`; **Copy** is offered only where the browser can write the clipboard, and clipboard history or sync may keep a copy. **Credential inventory (OK-214 S1).** An Administrator opens **Kubeconfigs** for a user on the Users page to inspect (issued, expiry, last use, state; never the token) and individually revoke that user's credentials, leaving the others valid; this includes the own row; only a Super Admin can do so for a Super Admin. Apply `015_credential_inventory.sql` (adds the `CredentialRevoked` identity audit action and its `grant_id`). Every request rechecks the enabled Local account, the approved access profile revision, the active and freshly observed enrollment and native target RBAC, so account disablement, removal from the access profile, enrollment revocation or RBAC removal deny access immediately. Only a SHA-256 digest of the token is stored. Issuance and revocation are audited without the token. Lifetime policy changes apply to new credentials only; they never extend existing credentials. Apply `014_credential_lifetime_policy.sql` and grant the runtime role `SELECT` on `ok_console.local_credential_policy`.

Console and the existing Outbound receiver start independently of the gateway. A failed worker, unavailable target credential or occupied gateway port leaves Local downloads unavailable. The gateway retries with the same loaded, approved profile and checks the pinned target before reopening its listener. Browser availability and token issuance require a healthy gateway and a fresh authoritative catalogue decision. Gateway requests recheck that decision and the account. After a worker recovery or Console restart, existing credentials work again without a new download.

## DEV activation and rollback

1. Obtain separate owner approval for the specific deployment and RBAC changes on `ok-ai`. Record the current Console revision and configuration, active Outbound enrollment ID and Kubernetes UID, approved endpoint/CA/leaf and private egress path, and the exact namespace, user and credential identity. Confirm which approved Local authentication profile will be used. The existing shared DEV Console cannot enable this build's loopback-only Local profile as a remote service. Qualify its intended access boundary before setting the gateway variables there.
2. Stage the additive database migration and backup, then verify the runtime can insert audit and token metadata and cannot edit audit. Verify request metadata auditing on the target. Stage the exact target RBAC and short-lived token rotation through the established owner paths. Activate a single explicitly approved profile and compare both the browser download and command results against the disposable evidence. Confirm another namespace, Secrets, streaming requests and changed identity are denied.
3. For rollback, remove the gateway profile setting and roll back the candidate runtime to the recorded revision. Remove the exact impersonation and namespace grants through the owner path. Revoke the credentials of the retired profile revision in the existing database (`UPDATE ok_console.local_gateway_credentials SET revoked_at = clock_timestamp(), revoke_reason = 'Revoked' WHERE revoked_at IS NULL`) because they outlive gateway activations, and retain audit and migration state. Verify downloads and old tokens fail and the prior OIDC and Outbound observation behavior still works. Reconfirm owner approval when re-enabling. Rehearse this sequence with an unexpired token and the same approved profile before increasing scope.
4. Production promotion follows DEV acceptance and a separate security qualification. Review public Local account lifecycle and recovery, abuse controls, TLS, per-installation tenant and process/credential isolation, token rotation, database grants and retention, failure of either replica or database, target audit coverage and rollout/rollback evidence. Keep production off until those gates and owner approval are complete.

### DEV readiness evidence

- **Target custody and effective RBAC.** Have the target owner approve the actual endpoint, trust material, dedicated ServiceAccount, credential rotation and mount path. Record which OS identities and containers can read the mount. The worker has a separate process and shares the Console OS identity in this build. Verify the approved credential isolation on the intended deployment. Check effective policy for both the actual ServiceAccount and the mapped user, including additive role bindings and their groups. Prove denial of other users, group and UID impersonation, direct workload access by the ServiceAccount, and workload access outside the approved pod reads. [Kubernetes impersonation and RBAC](https://kubernetes.io/docs/reference/access-authn-authz/user-impersonation/)
- **Audit privileges and durability.** As the actual Console runtime role through its deployed connection pool, verify the audit table is owned by a separate migration role. Verify effective `INSERT` and denial of `SELECT`, `UPDATE`, `DELETE`, `TRUNCATE`, and privilege changes, including inherited privileges and ownership. Capture effective `synchronous_commit` and server `fsync` for the deployed writer. Require durable local WAL and evidence that the actual failover policy preserves acknowledged audit if failover is in scope. Confirm that an audit write failure denies credential issuance and response data, then correlate Console request IDs with target Kubernetes audit IDs. [PostgreSQL WAL durability settings](https://www.postgresql.org/docs/16/runtime-config-wal.html)
- **Disable, rollback and re-enable.** Obtain an unexpired test token, remove the opt-in profile, and verify that the Local download and existing token fail while Console and Outbound continue. Roll back to the recorded revision while disabled, then repeat. Restore the candidate and the same approved profile only after owner authorization. Verify the same old token still fails and that a fresh download works. Retain the audit records and revoke the retired credentials as part of operational rollback.
- **Non-loopback Local authentication.** Obtain approval for the specific deployment profile before shared DEV activation. Qualify how remote users reach Console and the TLS gateway, including account lifecycle, session and CSRF controls, throttling, network exposure and administrative access. The current opt-in is accepted only with the existing HTTPS loopback Local DEV profile.

## Disposable qualification

On the reviewed ARM64 Docker Desktop prerequisite, install the locked Console Node dependencies. Use source from the pinned upstream Producer checkout. Run:

```sh
python3 scripts/ok258-lab/run.py /path/to/openkubes/platform/console/observed-state-producer /path/to/Engineering-Evidence/openkubes/ok258-run
```

The runner uses a brand-new named kind cluster and dedicated PostgreSQL container. It uses a private scratch kubeconfig, seeds the approved enrollment record before activation, runs the unchanged Producer code using the disposable API, then activates via actual mTLS Outbound observation. Chromium submits real Local login and downloads the workstation credential. The runner covers catalogue ID reuse and ownership conflicts, enrollment replacement, UID mismatch, stale or revoked enrollment, worker startup and termination, port collision, credential loss and expiry, and recovery with old tokens. It compares the disposable container and kind baseline before and after cleanup. Keep the redacted evidence in the established Engineering Evidence store.
