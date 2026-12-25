# OK-258 private Kubernetes DEV candidate

The opt-in candidate runs one read-only Console replica and one isolated target worker. Local sign-in requires the pinned owner client certificate, verified by Console at TLS, and the ordinary Local password. OIDC keeps its existing client, PKCE flow, account mapping and session method. The canonical Console owns exceptional sign-in, enrollment changes and the Outbound receiver. The candidate reads the installation's verified Outbound observations with a dedicated PostgreSQL login that cannot change enrollment records.

The worker has its own Pod, ClusterIP and mTLS identity. Only its Pod mounts the target token. Console sends an allowlisted operation and the reviewed profile revision to the worker. The worker verifies the Console client certificate and uses the existing bounded Kubernetes forwarding and exact-user impersonation. Restarting or replacing the worker retires the gateway activation and its old grants. The worker and the gateway-only Secret mounts are excluded from Console readiness. Missing gateway files keep issuance and forwarding closed.

## Authentication assurance modes

The in-cluster profile selects its authentication assurance with `OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE`:

- **`client-cert` (default).** Local password plus a pinned browser client certificate, verified by Console at TLS. This is the original possession-factor profile and is unchanged.
- **`password-single-operator` (opt-in, OK-258 D-i).** The Local password together with the server-side PostgreSQL session, CSRF and same-origin check authenticates the one pinned operator; no browser client certificate is required. It is default-off and additionally requires `OK_CONSOLE_LOCAL_SINGLE_OPERATOR=true`, and the client-certificate settings must be absent. Everything downstream of sign-in — the revocable kubeconfig credential (installation lifetime policy, default 30 days, OK-261), scoped impersonation, native target RBAC, worker-only credential custody and durable insert-only audit — is identical to the default mode.

`password-single-operator` is for a **trusted single-operator DEV installation on a private endpoint only**. Serve it from a dedicated read-only Local-access Console behind a private host such as `https://console-local.ok-shared.internal`, kept separate from the canonical Console that owns OIDC, exceptional sign-in and the Outbound receiver. A possession factor (browser client certificate, WebAuthn or cluster OIDC) is required before widening to more than one operator, to production, or to any publicly reachable endpoint. The disposable-cluster qualification harness is unchanged by the assurance mode: it still proves the gateway, worker, RBAC, token lifecycle and audit; only the Console sign-in step differs (password instead of client certificate).

## Owner gates before applying anything

1. Re-capture the shared DEV Console Deployment and active Service selectors. Confirm the rollback baseline is still revision 77, with image `sha256:13b494bf11ac8787b587add5c139a625bc817dac8f1d59c49efa0e47ae16b64b`, or have the owner record a newer baseline. Preserve its exact Deployment and referenced config. The candidate uses a distinct selector and must never become an endpoint of a canonical Service. Do not apply a historical shared overlay.
2. Recheck the existing `ok-shared/platform/ok-ai` Outbound intent, cluster UID and stable Evidence pin. Select the one namespace and the one ordinary Local operator. Verify the separately trusted private Kubernetes endpoint, CA and leaf pin. Require the exact existing Outbound binding to stay Current during rollout and acceptance.
3. Prove a private route from the candidate network to the target API. The earlier canonical Console pods timed out on the direct API route. The rendered worker policy allows only the reviewed target IP and port. It cannot create underlying connectivity. Use the existing private routing or VPN and check it in the approved window. Leave API and worker Services internal. Kubernetes NetworkPolicy requires a supporting network plugin. [Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
4. Prepare the owner client certificate and dedicated Console/worker mTLS identities using the existing private certification mechanism. Console and gateway need different exact HTTPS origins. For one owner, use loopback port-forwards to the new candidate Service and certificates with the matching IP SAN. Keep the approved browser, TLS gateway and worker trust files separate from the target credential. If OIDC is enabled on the candidate, register a distinct client and its exact callback on the existing issuer. Use candidate-specific session envelope keys, a Local authentication pepper and OIDC credentials.
5. The migration owner verifies a recoverable baseline, then applies the existing `005_local_identity.sql` and `011_local_gateway.sql` in order through the existing PostgreSQL migration process. Provision a dedicated unprivileged login in the existing database. Set `runtime_role`, `runtime_epoch`, `canonical_epoch` and `operator_id` when applying `deploy/kubernetes/ok258-dev-grants.sql`. Use the new login, an unused candidate epoch, the epoch read from the canonical Deployment and the approved Local account UUID. Keep the candidate epoch in sync with its configuration. The new login may read and lock the approved account for authentication and operate on only its session, OIDC transaction and token rows. Existing roles retain their prior table privileges. Verify both logins and check read-only enrollment access and permanent, insert-only audit storage. Issuance and forwarding audit writes refuse non-durable commit settings. Verify real HA guarantees separately. [PostgreSQL row security](https://www.postgresql.org/docs/16/ddl-rowsecurity.html) · [PostgreSQL WAL durability](https://www.postgresql.org/docs/16/runtime-config-wal.html)
6. For a fresh, empty Local identity store, the owner invokes `node deploy/kubernetes/ok258-prepare-operator.mjs USERNAME /absolute/private/operator.sql` at a trusted terminal. It prompts for the password and saves a protected verifier-only SQL file. The migration owner reviews and applies it with `ON_ERROR_STOP`. It initializes one ordinary reader and records the action, and refuses an initialized or populated store. Use the emitted UUID as the access profile subject. Protect the file as credential material. An existing Local store requires its existing authorization and account management process.
7. Use the existing RBAC renderer with the reviewed profile and review effective RBAC on the target. Provision the dedicated ServiceAccount and namespace policy only in the approved scope. Issue a short-lived target TokenRequest via the authorized target owner and mount the token as the worker-only Secret. The target owner holds mint permission. During rollback, revoke the exact impersonation permission and delete the dedicated target ServiceAccount to invalidate its token. Verify rejection with the Kubernetes authentication API before recreating the account and issuing a new credential. [Kubernetes ServiceAccount token invalidation](https://v1-34.docs.kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/)

## Render an isolated candidate

Build the merged candidate with `VITE_CONSOLE_DATA_MODE=bff` and `VITE_CONSOLE_AUTH_MODE=local-oidc` for dual sign-in. Pin the deployment image by registry digest. Supply the reviewed active Console Deployment JSON and the following settings to `node deploy/kubernetes/ok258-dev-candidate.mjs baseline.json settings.json > candidate.json`. Rendering is local only.

```json
{
  "image": "registry.example/ok-console@sha256:<qualified-digest>",
  "consoleOrigin": "https://127.0.0.1:58676",
  "gatewayOrigin": "https://127.0.0.1:58679",
  "operatorPin": "<sha256 of the DER operator client leaf>",
  "consoleClientPin": "<sha256 of the DER Console-to-worker client leaf>",
  "targetCidr": "10.70.0.12/32",
  "targetPort": 6443,
  "databaseSelector": {"cnpg.io/cluster": "ok-console-db"},
  "producerSelector": {"app.kubernetes.io/instance": "openkubes-observer"},
  "oidcClientId": "ok258-personal-dev",
  "epoch": "owner-approved-candidate-epoch",
  "gatewayEnabled": true
}
```

For the `password-single-operator` variant (OK-258 D-i), omit `operatorPin`, add `"assurance": "password-single-operator"`, and set `consoleOrigin` to the private Local-access host (for example `https://console-local.ok-shared.internal`). The render then drops the browser client-certificate settings and the operator client-CA mount (`ok258-operator-ca` is not needed in this variant), and keeps the Console TLS identity, the gateway listener and the worker mTLS path unchanged.

For a federated candidate, add the approved private OIDC egress rule as `oidcEgress`. It has the same shape as one NetworkPolicy egress rule. By default the candidate has no direct ingress allowance. Review protocol, port, namespace and selector for every generated policy. The candidate uses the existing Console PSA posture and dedicated database and authentication credentials. The migration owner runs migration before rollout. Canonical serving, receiver and authentication keys stay in the canonical Deployment.

If the existing PostgreSQL or observed-state service already has an ingress policy, review a separate ingress allowance restricted to same-namespace Pods labelled `app.kubernetes.io/name: ok258-console` and the existing destination port. DEV preflight found `ok-console-postgres` and `openkubes-observer` ingress policies. Verify their current selectors and the exact endpoints before approving any allowance. Never introduce an ingress policy on a shared workload that was previously unrestricted, as this would isolate its current callers. Retain the candidate Console's database and observed-state allowances until the Console itself is removed.

| Secret name | Required entries and custody |
| --- | --- |
| `ok258-operator-ca` | `ca.crt`. Owner client trust, mounted on Console. |
| `ok258-console-tls` | `tls.crt`, `tls.key`. Candidate Console TLS identity. |
| `ok258-postgres` | `url`, `ca.crt`. Dedicated candidate database login and PostgreSQL trust CA. |
| `ok258-console-auth` | `keys.json` with primary key ID `ok258`, `pepper`, and for federated sign-in `oidc-client-secret` and the approved `oidc-subjects.json`. |
| `ok258-access-profile` | `profile.json`, `api-ca.pem`. Both Pods can read these public pins and the reviewed profile. Set `apiCaFile` to `/run/ok258/profile/api-ca.pem` and `credentialFile` to `/run/ok258/target/token`. |
| `ok258-browser-tls` | `ca.crt`, `tls.crt`, `tls.key`. Console's dedicated gateway listener. |
| `ok258-worker-client` | `ca.crt`, `tls.crt`, `tls.key`. Console's worker trust and client identity. |
| `ok258-worker-server` | `ca.crt`, `tls.crt`, `tls.key`. Client trust and worker TLS leaf. The leaf covers `ok258-target-worker.<namespace>.svc`. |
| `ok258-target-credential` | `token`. Target worker only. Mount the directory so atomic Secret updates can take effect. |

For access profile or trust rotation, disable the gateway, update the reviewed Secrets and restart both candidate Deployments before testing a new download. This loads the same profile revision and trust on both sides. Retain a protected, unexpired prior token for the rejection check.

After owner approval, review `candidate.json` with server-side dry run in the explicit hosting context. Apply the approved candidate only after its private route, trust material, database grants and target RBAC are in place. Check the Console and worker Deployments separately and confirm the canonical Service selectors and active Outbound route are identical to the recorded baseline.

For personal access, use the authorized hosting context and namespace. Use the same local ports as the approved origins in the candidate settings.

```sh
kubectl --context "$OK258_HOST_CONTEXT" --namespace "$OK258_NAMESPACE" \
  port-forward --address 127.0.0.1 service/ok258-console 58676:8787 58679:8791
```

Attach the owner client certificate to the browser Console origin, sign in, select ok-ai and download the kubeconfig. Use that exact file with `kubectl --kubeconfig "$OK258_DOWNLOAD" get pods`. Check that listing pods in a second namespace and reading Secrets are denied. Verify OIDC with a separate session and correlate the gateway audit reference with the Kubernetes audit record. Log out and confirm the downloaded file keeps working (OK-261), then select **Revoke kubeconfigs** and confirm it stops working.

In the `password-single-operator` variant the sign-in step is simpler: open the private Local-access host, enter the ordinary Local username and password (no client certificate, no special browser), then select ok-ai and download as above. The namespace/Secret denial, revocation (redownload and **Revoke kubeconfigs**; logout does not revoke since OK-261), OIDC/Outbound regression and rollback checks are identical.

## Disable and rollback

A gateway disable keeps the read-only Console running. Re-render and apply with `"gatewayEnabled": false` to remove the gateway listener and Service port. Remove the worker Deployment, its ClusterIP and its NetworkPolicies. Stop the gateway port-forward and have the target owner revoke the exact impersonation grant and delete the dedicated ServiceAccount. Keep the retained Console's database, observed-state and approved OIDC access.

For full candidate removal, remove its Console Deployment and Service and then its dedicated allowances. Disable login for its database role. Keep the reviewed authentication row policies, additive migrations and audit history. Verify canonical revision 77, both serving replicas, OIDC, the Outbound UID and fresh Evidence. After a later approved re-enable, require an unexpired prior token to fail and verify a new download succeeds.

## Canonical ok-shared DEV limits

Canonical Local login uses the existing Console URL. The `/ok258-kubernetes` route reaches the dedicated token-only listener. The initial workflow is scoped to one approved Local operator, one `ok-ai` cluster, and `ok258-personal`.

- The owner issues the initial **short-lived Kubernetes TokenRequest** (at most one hour) to the dedicated worker ServiceAccount and saves it only in the worker-mounted Secret. **The worker renews it automatically** (OK-261): once a third of its lifetime remains, it requests a new one-hour token for its own ServiceAccount over the pinned target TLS and keeps it in memory (the Secret mount is read-only). The rendered RBAC grants only `create` on `serviceaccounts/token` for that ServiceAccount. Renewal never extends user authorization. If the worker restarts after the Secret's token expired, Get Kubeconfig is withdrawn until the owner provides a new initial token; deleting the ServiceAccount or the renewal RoleBinding stops renewal and invalidates all worker tokens.
- Each downloaded kubeconfig carries a **30-day credential** (OK-261), independent of Local sign-out and Console or worker restarts. Each download or copy adds an independent credential up to the installation limit (OK-262, default 5); Administrators revoke individual credentials on the Users page and **Revoke kubeconfigs** revokes them all. Account disablement, access-profile changes, enrollment revocation and RBAC removal deny it at the next request. While the worker credential is unavailable, requests fail until the gateway recovers; the user credential is kept.
- Use **one gateway-enabled canonical Console replica**. The gateway listener and its worker connection live in the Console process. Restore the ordinary replica count only after disabling the gateway. Apply `013_local_gateway_credentials.sql` and the updated `ok258-dev-grants.sql` before enabling this build.

## Native access lock functions (RC.49, disposable qualification only)

Native Developer credentials (ADR-046) lock their enrollment row, Pull or Outbound, through `ok_console.native_lock_binding`, added by `023_native_binding_lock.sql`. It supersedes the Pull-only `ok_console.native_lock_enrollment` from `018_native_enrollment_lock.sql` for issuance. It locks a row only if it is the only live enrollment of its cluster UID in the environment and tenant and its pin is unchanged: the server certificate for Pull, or the connector's peer certificate fingerprint for Outbound. The split issuing login keeps read-only enrollment access. On a disposable copy of the Shared DEV roles, the non-superuser owner of `ok_console.cluster_enrollments` (`ok_console`) applies the migration and grants `EXECUTE` in one transaction. The function then belongs to that owner and runs with its privileges. The `ok_console` schema stays owned by `postgres`. Do not run this as a superuser or change the function owner.

OIDC Developers (Keycloak with MFA on Shared DEV) also need their session row locked while issuance commits. The split login's row security shows it only the Local operator's sessions, so `019_native_session_lock.sql` adds `ok_console.native_lock_session(text)`. It locks exactly one active OIDC session by digest, returns only a boolean and never reaches Local sessions. Apply it in the same transaction as `ok_console`, which already reads and updates sessions; `ok_console.sessions` stays owned by `postgres`. `020_native_credential_scope.sql` (no definer) records each native credential's environment and tenant, makes credential identity and scope immutable, and refuses to replace a route's cluster UID while a credential could still authenticate: until its anchor deletion is confirmed, or 10 minutes after its expiry. `postgres`, the owner of `local_gateway_credentials`, applies it after the transaction below. It grants `ok_console` (the enrollment writer, which otherwise cannot read credentials) `SELECT` on only the seven columns the guard reads. After an enrollment is revoked, the Console revokes those credentials through the original issuer, so keep the old native profile until re-enrollment succeeds; until then it answers 409 `NATIVE_REVOCATION_PENDING`.

```sql
-- psql -v ON_ERROR_STOP=1 -v issuing_login=<split issuing login>, connected as ok_console (owner of cluster_enrollments)
BEGIN;
SET LOCAL lock_timeout = '5s';
\i bff/security/postgres/018_native_enrollment_lock.sql
\i bff/security/postgres/019_native_session_lock.sql
\i bff/security/postgres/023_native_binding_lock.sql
GRANT EXECUTE ON FUNCTION ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text) TO :"issuing_login";
GRANT EXECUTE ON FUNCTION ok_console.native_lock_session(text) TO :"issuing_login";
SELECT p.oid::regprocedure AS function, p.proowner::regrole AS owner, p.prosecdef, p.proconfig,
  has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
  has_function_privilege(:'issuing_login', p.oid, 'EXECUTE') AS login_execute
FROM pg_proc p WHERE p.oid IN (to_regprocedure('ok_console.native_lock_binding(text, uuid, uuid, text, text, text, text)'),
  to_regprocedure('ok_console.native_lock_session(text)'));
-- Expect two rows, each with owner = ok_console, prosecdef = t, proconfig = {"search_path=pg_catalog, pg_temp"},
-- public_execute = f and login_execute = t. Otherwise ROLLBACK.
COMMIT;
-- Then, connected as postgres: \i bff/security/postgres/020_native_credential_scope.sql, then ok258-dev-grants.sql.
-- Both are idempotent; 020 replays without changing grants beyond the guard columns. 020 is one atomic statement:
-- an interrupted run changes nothing, so recover by running it again.
```

`ok258-dev-grants.sql` with `canonical_local=true` checks the same shape for both and grants the same `EXECUTE`. It now also requires `environment_id` and `tenant_id` (the Console's `OK_CONSOLE_ENVIRONMENT_ID` and `OK_CONSOLE_TENANT_ID`): the canonical login then reads and writes native credentials recorded in exactly that environment and tenant, and only the operator's Gateway credentials. It refuses to run while native credentials without a recorded scope are outstanding. If either function is missing, unsafe or not granted, the Console logs `NATIVE_ISSUANCE_DISABLED` and issues no native credential until a restart passes the check. Listing, revocation and UID-scoped anchor reconciliation of credentials issued earlier stay available. Its authentication, observation, kubeconfig and gateway paths are unaffected. Native transactions bound idle time between statements to 5 s (`idle_in_transaction_session_timeout`, a stricter server setting is kept), so a stalled or partitioned Console cannot hold the enrollment, account or session row locks. To stop issuance, revoke either grant and restart; revocation keeps working. The additive functions can stay.

## Disposable qualification

```sh
docker build --build-arg VITE_CONSOLE_DATA_MODE=bff \
  --build-arg VITE_CONSOLE_AUTH_MODE=local-oidc -t ok-console:ok258-kube-qualification .
python3 scripts/ok258-lab/kubernetes.py /absolute/path/to/observed-state-producer \
  /absolute/path/to/Engineering-Evidence/openkubes/ok258-kubernetes-dev ok-console:ok258-kube-qualification
```

The runner uses a new named kind cluster and restores the baseline after it exits. Its OIDC issuer exists only for disposable qualification. The initial target ServiceAccount token, credentials and browser cookies are disposable. The default kind network plugin does not establish policy enforcement in the live Cilium topology. Qualify the exact target route and effective policy for the real candidate before owner activation.
