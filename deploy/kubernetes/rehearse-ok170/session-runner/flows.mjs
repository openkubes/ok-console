// All browser traffic uses the CA-verifying transport, including redirects and assets.
// No HAR, tracing, screenshots, downloads, persistent profiles or cookie jars.
export async function openFlow(browser, transport, origin) {
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' })
  const state = { context, callback: null, callbackRequests: 0, failed: false }
  await context.route('**/*', async (route) => {
    try {
      const request = route.request()
      const url = new URL(request.url())
      const isCallback = url.origin === origin && url.pathname === '/api/console/v0/auth/oidc/callback'
      if (isCallback) state.callbackRequests++
      const headers = await request.allHeaders()
      const result = await transport(url, { method: request.method(), headers, body: request.postDataBuffer() })
      if (isCallback) {
        state.callback = { ...result, transactionCookieSent: /(?:^|; )__Host-ok_console_oidc=.+/.test(headers.cookie ?? '') }
      }
      const responseHeaders = { ...result.headers }
      delete responseHeaders['transfer-encoding']
      delete responseHeaders['content-length']
      delete responseHeaders['content-encoding']
      if (Array.isArray(responseHeaders['set-cookie'])) responseHeaders['set-cookie'] = responseHeaders['set-cookie'].join('\n')
      // Playwright routes only the first request in an HTTP redirect chain.
      // A document refresh starts a NEW navigation and therefore re-enters this
      // transport. Keep Set-Cookie semantics, but never let Chromium follow an
      // unverified redirect on its own. Meta refresh works under the BFF's CSP.
      if ([301, 302, 303, 307, 308].includes(result.status) && responseHeaders.location) {
        const destination = new URL(responseHeaders.location, url)
        if (destination.protocol !== 'https:' || !['console.ok-shared.internal', 'keycloak.ok-shared.internal'].includes(destination.hostname)) throw new Error('REDIRECT_INVALID')
        const escaped = destination.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
        delete responseHeaders.location
        responseHeaders['content-type'] = 'text/html; charset=utf-8'
        await route.fulfill({ status: 200, headers: responseHeaders, body: `<meta http-equiv="refresh" content="0;url=${escaped}">` })
      } else await route.fulfill({ status: result.status, headers: responseHeaders, body: result.body })
    } catch {
      state.failed = true
      await route.abort('failed').catch(() => {})
    }
  })
  state.page = await context.newPage()
  try {
  await state.page.goto(`${origin}/api/console/v0/auth/oidc/start`, { timeout: 15000 })
  await state.page.locator('#username').waitFor({ timeout: 15000 })
  await state.page.locator('#password').waitFor({ timeout: 15000 })
  if (state.failed || state.callback || new URL(state.page.url()).hostname !== 'keycloak.ok-shared.internal') throw new Error('FLOW_INVALID')
  return state
  } catch (error) {
    await context.close()
    throw error
  }
}

export async function submitFlow(state, identity) {
  await state.page.locator('#username').fill(identity.username)
  await state.page.locator('#password').fill(identity.password)
  await Promise.all([
    state.page.waitForURL((url) => url.hostname === 'console.ok-shared.internal', { timeout: 15000 }),
    state.page.locator('#kc-login').click({ timeout: 15000 }),
  ])
  // waitForURL includes the navigation response; the route has captured the callback.
  if (state.failed || !state.callback) throw new Error('FLOW_INVALID')
  return state.callback
}
