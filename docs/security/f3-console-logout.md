# F-3 · Console sign-out ends the identity provider session

Status: implemented for review (IQ04 F-3, maintainer decision D4 option A). Security review and maintainer
approval are required before merge or any DEV Keycloak change.

## Behaviour

1. **Console session first.** Sign-out revokes the Console session family through the CSRF-protected
   `DELETE /api/console/v0/auth/session`, exactly as before (AC8). Cookies are cleared.
2. **Then the identity provider.** Only for an OIDC session, and only after a confirmed revocation, the browser
   opens `GET /api/console/v0/auth/oidc/logout`. The BFF answers `303` to the discovered `end_session_endpoint`
   with this client's `client_id` and the fixed Console origin as `post_logout_redirect_uri`
   (OpenID Connect RP-Initiated Logout 1.0). The route reads no input, so it cannot redirect elsewhere.
3. **No ID token is stored.** Without `id_token_hint`, Keycloak asks once ("Do you want to log out?") and then
   returns to the Console sign-in page.
4. **Local, Bootstrap and BreakGlass** sessions keep the Console-only sign-out.
5. **No `end_session_endpoint`:** the route returns to the Console. The Console session is already revoked.

## Required identity provider configuration

The Console's OIDC client must allow the Console origin as a post-logout redirect URI. In Keycloak this is the
client attribute `post.logout.redirect.uris`, set to `<console origin>/`. The disposable E2E realm sets it; DEV
does not yet.

## Effect on other applications and tokens

Keycloak ends this user's realm SSO session in this browser.

| Affected | Not affected |
| --- | --- |
| Other applications of the same realm in this browser (for example the account console) ask for a login again | Tokens already issued stay valid until they expire (for example an `ok2` access token, ≤ 60 s; OIDC kubeconfig ID tokens until `exp`) |
| Refresh tokens bound to that SSO session fail on their next refresh (kubelogin for OIDC kubeconfigs, `ok2`); the user re-authenticates | Offline tokens |
| Clients with backchannel logout configured are notified | Other browsers and devices (separate SSO sessions) |
| | Native ServiceAccount kubeconfigs and Local Gateway credentials (not issued by Keycloak) |

Logout CSRF: a link to the logout route can at most bring a user to Keycloak's confirmation page; without
`id_token_hint` Keycloak does not end the session unless the user confirms.

## Qualification (disposable Keycloak 26.6.4 + PostgreSQL)

`pnpm test:e2e:oidc`: 15/15, including `idp-logout.oidc.ts` (the next sign-in shows the Keycloak login form,
the account console asks for a login, the redirect carries only the fixed `client_id` and origin, no
`id_token_hint`) and the updated AC8 (revocation and cookie clearing before the identity provider step).
