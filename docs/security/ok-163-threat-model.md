# OK-163 Console authentication threat model

Status: **Implementation input — independent security review pending**

This threat model applies ADR-Platform-037 to the Console BFF, browser session,
OIDC provider, observed-state producer and exceptional local access. The React
login simulation is excluded from the trusted computing base.

Deployment and secret-management assumptions are specified separately in the
[`OK-163 security deployment profile`](ok-163-deployment-profile.md). The
assembled reviewer evidence is in
[`docs/evidence/ok-163`](../evidence/ok-163/README.md).

## Assets and trust boundaries

| Asset | Trust boundary | Required property |
| --- | --- | --- |
| OIDC code, verifier and provider tokens | IdP ↔ BFF callback | Server custody, one-time use, exact issuer/audience/redirect/state/nonce/PKCE validation |
| Opaque Console session | Browser ↔ BFF | Secure, HttpOnly, SameSite cookie; origin binding, rotation, expiry and revocation |
| Stable subject mapping | Identity mapper ↔ authorization | Trusted provider ID plus issuer-scoped subject; no email/display-name authority |
| Tenant/environment membership | Session store ↔ point-of-use evaluator | Exact current scope; ambiguity and removal fail closed |
| CSRF secret | Browser form/header ↔ BFF | Bound to session and origin; required in addition to SameSite for mutations |
| Observed state | BFF ↔ producer | TLS, explicit trust root and workload identity; read-only authorization |
| Break-glass credential and reason | Operator ↔ local verifier | Disabled by default, memory-hard verifier, rate limit, MFA where sustainable, short session and audit |
| Authentication Evidence | BFF ↔ audit store | Correlatable but no credentials, tokens, codes, cookies or unnecessary claims |

## Primary threats and controls

| Threat | Control and negative evidence |
| --- | --- |
| Session fixation or stolen cookie | Rotate after authentication/privilege change; opaque revocable reference; Secure/HttpOnly/SameSite; expiry tests |
| CSRF on future mutations | Origin validation plus session-bound CSRF token; missing/mismatched token denied |
| XSS steals provider tokens | Provider tokens never reach browser JavaScript or browser storage; CSP remains a defense-in-depth follow-up |
| Forged or confused-provider identity | Server-configured HTTPS issuer; `openid-client` verifies the ID-token signature against the discovered JWKS before subject mapping, with no TLS-only fallback. Accepted algorithms are the intersection of the discovered `id_token_signing_alg_values_supported` (RS256 if absent) and the library's supported asymmetric algorithms. `HS*` and `none` are rejected, and RSA keys must be at least 2048 bits. There is no local pin (`id_token_signed_response_alg` is not set). The BFF also checks ID-token issuer, audience, `nbf`/`exp`, nonce and state; it sends PKCE S256, whose enforcement is a provider registration requirement. Discovery, token exchange and JWKS still rely on TLS chain and hostname verification against Node's default roots plus `NODE_EXTRA_CA_CERTS` (not pinned), and on the issuer protecting its signing keys. Configure an issuer identifier, not a direct discovery-document URL; explicitly enforcing that distinction is a provenance follow-up. The Authorization Code callback rejects non-finite `iat` and values more than 30 seconds in the future. It requires `azp` for multiple audiences and checks any present `azp` against the client ID. Optional `at_hash`, when present, must match the returned access token; that token is not used for subsequent authorization. Follow-up verification: stalled JWKS response body (the current test stalls before headers), untrusted TLS and wrong certificate name at the JWKS host, empty or malformed JWKS, ambiguous key selection without `kid`, and live Keycloak interoperability. |
| Email/group claim privilege escalation | Stable provider-scoped subject mapping; explicit reviewed mapping; unknown or conflicting membership denied |
| Cross-tenant/environment access | Scope is bound into the server context and rechecked at point of use |
| Expired, revoked or stale membership continues | Idle and absolute expiry plus server revocation; no outage-based extension |
| Authentication becomes operation authority | Evaluator checks exact permission/scope/assurance; later mutation still traverses Policy, Authority and execution |
| Producer impersonation or observation interception | HTTPS with explicit CA and workload identity; no plaintext shared-service exception |
| Break-glass becomes everyday fallback | Disabled by default; mutually constrained Bootstrap/OIDC modes; reason-bound shorter session, principal/global rate limiting, high-signal Evidence and periodic review |
| Login CSRF or oversized credential submission | Exact Origin and JSON checks occur before the bounded body is read; generic credential errors reveal no account state |
| Error/log/support-bundle credential leak | Normalized unauthenticated errors and recursive forbidden-field tests; never log headers or secret material |

## Security decisions still requiring implementation evidence

1. OIDC provider interoperability, JWKS rotation and negative-token evidence
   against the selected deployment provider.
2. Session-store durability, encryption, key rotation and revocation propagation.
3. Cookie issuance/logout and CSRF/origin implementation.
4. TLS certificate issuance and workload identity for the producer path.
5. Identity/group mapping lifecycle and removal behavior.
6. Break-glass hashing parameters, MFA, credential custody and offline recovery.
7. Audit/Evidence retention and privacy access policy.

## Implemented evidence

The first server-side session slice covers opaque cookie references, hashed
store keys, rotation, shorter exceptional-session expiry, idle and absolute
expiry, revocation, cookie-smuggling rejection and origin-plus-token CSRF
checks. That original in-memory reference remains test-only and is deliberately
not accepted for multi-replica production use or durable revocation.

The HTTP boundary now provides authenticated inspection, rotation and logout.
It keeps the opaque session reference in an HttpOnly cookie, delivers the
session-bound CSRF value in a separate readable Secure cookie, requires the
value in a header together with an exact configured Origin for both mutations,
and clears both cookies after invalid session detection or logout. Session
creation is limited to the reviewed OIDC callback and the independently
disabled exceptional-access endpoint described below.

The ADR-038 PostgreSQL reference adapter adds application-layer AES-256-GCM
encryption for the minimal authorization context, digest-only cookie and CSRF
lookup material, database-time expiry, transactionally exclusive rotation,
cross-replica session-family revocation (including rotate/logout races),
deployment-epoch invalidation and a mandatory current
authorization-revision check before protected authorization. Its conformance
suite runs against a real PostgreSQL service in CI. Runtime TLS/key provisioning,
failover and restore exercises remain required production evidence.

The runtime now selects `disabled` or `postgres` explicitly and never falls
back to memory. PostgreSQL mode installs session-backed authorization together
with exact-Origin CSRF checks, requires verified TLS (apart from an explicit
loopback-only development switch), reads database credentials and envelope keys
only from bounded absolute file paths, and fails process startup on incomplete
configuration. The first revision validator compares against an explicitly
deployed identity-mapping revision; publishing that revision with every mapping
change remains an operational requirement until a live policy adapter exists.

The OIDC boundary now uses pinned `openid-client` protocol validation for the
Authorization Code flow with PKCE S256, State and Nonce. The three one-time
values are encrypted in PostgreSQL, referenced by a short-lived HttpOnly cookie,
and atomically consumed before token exchange. A validated issuer-scoped `sub`
must match a reviewed static mapping; email, display-name, group, and role claims
cannot create authority. Provider tokens never enter browser storage or the
session database. Deployment-provider interoperability and adversarial token
fixtures remain mandatory acceptance evidence before production readiness.

The browser now has explicit OIDC, Bootstrap, and BreakGlass live profiles. It
restores only the redacted `ConsoleSession` projection, navigates only to the
fixed same-origin OIDC start path, and submits exceptional credentials only to
the fixed same-origin local endpoint. Password state is cleared after either
outcome. Bootstrap removes the federated entry; BreakGlass retains OIDC as the
primary path. The profile controls presentation only—the BFF independently
enforces activation. Logout uses the readable session-bound CSRF value, while
the browser never reads the HttpOnly session reference or provider tokens. A
configuration guard prevents any live authentication from using fixture data.

The exceptional-access boundary is disabled by default and activated only by an
explicit PostgreSQL runtime mode. Bootstrap is mutually exclusive with OIDC;
BreakGlass requires OIDC. A fixed same-origin JSON endpoint checks Origin and
content type before reading a 16 KiB-bounded body, normalizes account/input
failures, and returns only opaque Console cookies plus the public session
projection.

The verifier performs asynchronous memory-hard scrypt, follows the same KDF
path for unknown principals, requires a bounded operational reason, and uses
HMAC-digest-only PostgreSQL throttle state across replicas. It blocks both five
failures for one principal and 50 failures across rotating principals in the
15-minute window. Durable, credential-free audit Evidence uses database time,
a correlation ID and a separately domain-separated principal digest. Audit,
throttle, KDF, and session dependency failures fail closed; an already issued
session is revoked if its granted Evidence cannot be persisted. The deployment
must give the runtime identity INSERT-only audit access and separately control
retention. Credential custody, MFA feasibility, recovery exercises and
production acceptance remain reviewed follow-ups.

None of these is satisfied by the graphical prototype or by the v0alpha1 data
shapes alone.
