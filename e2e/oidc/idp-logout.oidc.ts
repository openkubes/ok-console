import { expect, test } from '@playwright/test'
import { confirmIdentityProviderLogout, harness, signInMapped, startOidc } from './support'

// F-3 (IQ04): Console sign-out also ends the Keycloak SSO session, so the next sign-in cannot silently
// select the previous identity. The Console session is revoked first (AC8); no ID token is stored.
test('F-3: Console sign-out ends the identity provider session; the next sign-in shows the login form', async ({ page }) => {
  await signInMapped(page)
  const leave = page.waitForRequest(request => request.url() === `${harness().origin}/api/console/v0/auth/oidc/logout`)
  await page.getByRole('button', { name: /^Sign out of / }).click()
  await leave
  const endSession = page.waitForRequest(request => request.url().startsWith(harness().issuerOrigin) && new URL(request.url()).pathname.endsWith('/protocol/openid-connect/logout'))
  const target = new URL((await endSession).url())
  // Fixed by the server: this client's ID and the Console origin; no token hint and nothing from the browser.
  expect(target.searchParams.get('client_id')).toBe('ok-console-e2e')
  expect(target.searchParams.get('post_logout_redirect_uri')).toBe(`${harness().origin}/`)
  expect(target.searchParams.has('id_token_hint')).toBe(false)
  await confirmIdentityProviderLogout(page)
  await expect(page.getByRole('heading', { name: /Welcome to/ })).toBeVisible()
  // The SSO session is gone: the authorization request shows the Keycloak login form instead of a silent code.
  await startOidc(page)
  // A sibling application on the same realm (the Keycloak account console) also asks for a login again.
  await page.goto(`${harness().issuer}/account`)
  await expect(page.locator('#username')).toBeVisible()
})

test('F-3: the logout route takes no input and redirects only to the identity provider with the fixed origin', async ({ request }) => {
  const response = await request.get(`${harness().origin}/api/console/v0/auth/oidc/logout?post_logout_redirect_uri=https://attacker.invalid/&client_id=other`,
    { maxRedirects: 0, ignoreHTTPSErrors: true })
  expect(response.status()).toBe(303)
  const location = new URL(response.headers()['location'])
  expect(location.origin).toBe(harness().issuerOrigin)
  expect(location.searchParams.getAll('post_logout_redirect_uri')).toEqual([`${harness().origin}/`])
  expect(location.searchParams.getAll('client_id')).toEqual(['ok-console-e2e'])
  expect(response.headers()['cache-control']).toBe('no-store')
})
