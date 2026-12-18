// All browser traffic uses the CA-verifying transport, including redirects and assets.
// No HAR, tracing, screenshots, downloads, persistent profiles or cookie jars.
const START_PATH = '/api/console/v0/auth/oidc/start'
const CALLBACK_PATH = '/api/console/v0/auth/oidc/callback'
const TRANSACTION = '__Host-ok_console_oidc'

// The exact value of a cookie sent in a request header; undefined unless it occurs exactly once.
export function cookieValue(header, name) {
  const values = (header ?? '').split(/;\s*/).filter((part) => part.startsWith(`${name}=`)).map((part) => part.slice(name.length + 1))
  return values.length === 1 && values[0] ? values[0] : undefined
}

export async function openFlow(browser, transport, origin, negative) {
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' })
  // expectedState and transactionValue stay in process memory only.
  const state = { context, callback: null, callbackRequests: 0, startRequests: 0, expectedState: null, failed: false }
  await context.route('**/*', async (route) => {
    try {
      // Nothing after the callback reaches the server (not even the landing refresh), so
      // only the callback response can have put a session in the jar the runner reads.
      // guard: live-flow-after-callback
      if (state.callback && !state.replaying) { await route.abort('blockedbyclient'); return }
      const request = route.request()
      const url = new URL(request.url())
      const isStart = url.origin === origin && url.pathname === START_PATH
      const isCallback = url.origin === origin && url.pathname === CALLBACK_PATH
      if (isStart) state.startRequests++
      if (isCallback) state.callbackRequests++
      const headers = await request.allHeaders()
      // guard: live-flow-replay-destination
      if (state.replaying && (!isCallback || url.href !== state.callbackUrl)) {
        await route.abort('blockedbyclient')
        return
      }
      // guard: live-flow-mismatch
      if (isCallback && negative === 'state-mismatch') url.searchParams.set('state', 'ok170-intentionally-wrong')
      if (isCallback && negative === 'transaction-replay') {
        // guard: live-flow-replay-capture
        state.callbackUrl = url.href
        // guard: live-flow-replay-cookie
        if (state.replaying) headers.cookie = `${TRANSACTION}=${state.transactionValue}`
      }
      const result = await transport(url, { method: request.method(), headers, body: request.postDataBuffer() })
      if (isStart && result.headers.location) {
        // The authorization request carries the state the callback must echo.
        state.expectedState = new URL(result.headers.location, url).searchParams.get('state') || null
      }
      if (isCallback) {
        const codes = url.searchParams.getAll('code')
        const states = url.searchParams.getAll('state')
        state.callback = {
          ...result,
          code: codes.length === 1 && codes[0] !== '',
          error: url.searchParams.has('error'),
          stateMatches: Boolean(state.expectedState) && states.length === 1 && states[0] === state.expectedState,
          transactionValue: cookieValue(headers.cookie, TRANSACTION),
        }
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
  await state.page.goto(`${origin}${START_PATH}`, { timeout: 15000 })
  await state.page.locator('#username').waitFor({ timeout: 15000 })
  await state.page.locator('#password').waitFor({ timeout: 15000 })
  if (state.failed || state.callback || new URL(state.page.url()).hostname !== 'keycloak.ok-shared.internal') throw new Error('FLOW_INVALID')
  if (state.startRequests !== 1 || !state.expectedState) throw new Error('FLOW_INVALID')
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
