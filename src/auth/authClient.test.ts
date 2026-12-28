import { describe, expect, it, vi } from 'vitest'
import { ConsoleAuthError, MfaEnrolmentRequiredError, confirmMfa, createConsoleAuthClient, enrolMfa, runtimeAuthenticationMode } from './authClient'

const session = {
  apiVersion: 'auth.console.openkubes.io/v0alpha1',
  kind: 'ConsoleSession',
  data: {
    subject: { displayName: 'Live User', provider: 'provider-1', method: 'OIDC', assurance: ['Federated', 'MFA'] },
    session: { absoluteExpiresAt: '2026-08-22T10:00:00Z' },
  },
}

const localSession = {
  ...session,
  data: {
    subject: { displayName: 'Recovery Admin', provider: 'local', method: 'BreakGlass', assurance: ['Password', 'ExceptionalAccess'] },
    session: { absoluteExpiresAt: '2026-08-22T10:00:00Z' },
  },
}

describe('Console auth client', () => {
  it('signals only foreground user activity for the opted-in session and stops after logout', async () => {
    const calls = vi.spyOn(document, 'addEventListener')
    const removes = vi.spyOn(document, 'removeEventListener')
    const token = 'a'.repeat(43)
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'GET'
      ? new Response(JSON.stringify({ ...session, data: { ...session.data, activityRequired: true } }), { status: 200 })
      : new Response(null, { status: 204 }))
    const auth = createConsoleAuthClient({ mode: 'oidc', fetcher, readCookie: () => '__Host-ok_console_csrf=' + token })
    try {
      await auth.restoreSession()
      const listener = calls.mock.calls.find(([event]) => event === 'keydown')?.[1] as EventListener
      expect(listener).toBeDefined()
      await listener({ isTrusted: false } as Event)
      expect(fetcher).toHaveBeenCalledTimes(1)
      await listener({ isTrusted: true } as Event)
      await listener({ isTrusted: true } as Event)
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(fetcher).toHaveBeenLastCalledWith('/api/console/v0/auth/session/activity', expect.objectContaining({
        method: 'POST', headers: { 'X-CSRF-Token': token },
      }))
      await auth.logout()
      expect(removes).toHaveBeenCalledWith('keydown', listener)
    } finally { calls.mockRestore(); removes.mockRestore() }
  })

  it('carries the server-side exceptional-access method so the UI labels Bootstrap and Break-glass sessions apart', async () => {
    const bootstrap = { ...localSession, data: { ...localSession.data, subject: { ...localSession.data.subject, method: 'Bootstrap' } } }
    for (const [body, expected] of [[localSession, 'BreakGlass'], [bootstrap, 'Bootstrap'], [session, undefined]] as const) {
      const auth = createConsoleAuthClient({ mode: 'breakglass', fetcher: vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) })
      expect((await auth.restoreSession())?.exceptionalMethod).toBe(expected)
    }
  })

  it('carries the permissions the server granted the session (F07 navigation), none when they are missing', async () => {
    const granted = { ...session, data: { ...session.data, permissions: ['platform.read', 'clusters.read', 7] } }
    const bare = { ...session, data: { ...session.data, permissions: undefined } }
    for (const [body, expected] of [[granted, ['platform.read', 'clusters.read']], [bare, []]] as const) {
      const auth = createConsoleAuthClient({ mode: 'oidc', fetcher: vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) })
      expect((await auth.restoreSession())?.permissions).toEqual(expected)
    }
  })

  it('restores only a compatible public Console session', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(session), { status: 200 }))
    const auth = createConsoleAuthClient({ mode: 'oidc', fetcher })

    await expect(auth.restoreSession()).resolves.toMatchObject({
      method: 'oidc', identity: 'Live User', source: 'provider-1', assurance: 'Federated · MFA',
    })
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/auth/session', expect.objectContaining({
      method: 'GET', credentials: 'same-origin',
    }))
  })

  it('treats an unauthenticated response as an empty session', async () => {
    const auth = createConsoleAuthClient({ mode: 'oidc', fetcher: async () => new Response(null, { status: 401 }) })
    await expect(auth.restoreSession()).resolves.toBeNull()
  })

  it('fails closed for an incompatible session projection', async () => {
    const auth = createConsoleAuthClient({ mode: 'oidc', fetcher: async () => new Response(JSON.stringify({ kind: 'ConsoleSession', data: {} }), { status: 200 }) })
    await expect(auth.restoreSession()).rejects.toBeInstanceOf(ConsoleAuthError)
  })

  it('starts OIDC only through the fixed same-origin endpoint', () => {
    const navigate = vi.fn()
    const live = createConsoleAuthClient({ mode: 'oidc', navigate })
    const prototype = createConsoleAuthClient({ mode: 'prototype', navigate })
    live.startOidc()
    prototype.startOidc()
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/api/console/v0/auth/oidc/start')
  })

  it('submits exceptional credentials only to the fixed same-origin endpoint and accepts a local session', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(localSession), { status: 200 }))
    const auth = createConsoleAuthClient({ mode: 'breakglass', fetcher })
    await expect(auth.authenticateLocal({
      username: 'recovery-admin', password: 'one-time-secret', reason: 'Federation provider is unavailable',
    })).resolves.toMatchObject({
      method: 'local', identity: 'Recovery Admin', source: 'BreakGlass local account',
    })
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/auth/local', {
      method: 'POST', credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'recovery-admin', password: 'one-time-secret', reason: 'Federation provider is unavailable' }),
    })
  })

  it('normalizes rejected and unavailable exceptional-access responses', async () => {
    const rejected = createConsoleAuthClient({ mode: 'bootstrap', fetcher: async () => new Response(null, { status: 401 }) })
    const unavailable = createConsoleAuthClient({ mode: 'bootstrap', fetcher: async () => new Response(null, { status: 503 }) })
    const credentials = { username: 'admin', password: 'secret', reason: 'Initial platform bootstrap' }
    await expect(rejected.authenticateLocal(credentials)).rejects.toMatchObject({ retryable: false })
    await expect(unavailable.authenticateLocal(credentials)).rejects.toMatchObject({ retryable: true })
  })

  it('does not submit local credentials from a mode that does not expose exceptional access', async () => {
    const fetcher = vi.fn()
    const auth = createConsoleAuthClient({ mode: 'oidc', fetcher })
    await expect(auth.authenticateLocal({ username: 'admin', password: 'secret', reason: 'Emergency recovery attempt' }))
      .rejects.toMatchObject({ retryable: false })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('logs out with the readable session-bound CSRF value', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
    const auth = createConsoleAuthClient({
      mode: 'oidc', fetcher,
      readCookie: () => '__Host-ok_console_csrf=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await auth.logout()
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/auth/session', {
      method: 'DELETE', credentials: 'same-origin',
      headers: { 'X-CSRF-Token': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    })
  })

  it('never sends logout without a single CSRF token and refuses while the server still holds the session', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }))
    const auth = createConsoleAuthClient({
      mode: 'oidc', fetcher,
      readCookie: () => '__Host-ok_console_csrf=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA; __Host-ok_console_csrf=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    })
    await expect(auth.logout()).rejects.toBeInstanceOf(ConsoleAuthError)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/console/v0/auth/session', expect.objectContaining({ method: 'GET' }))
  })

  it('F-3: ends the identity provider session only after the Console session is revoked', async () => {
    const csrf = () => '__Host-ok_console_csrf=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const order: string[] = []
    const navigate = vi.fn((url: string) => { order.push(`navigate ${url}`) })
    const revoked = vi.fn(async () => { order.push('DELETE'); return new Response(null, { status: 204 }) })
    await createConsoleAuthClient({ mode: 'oidc', fetcher: revoked, navigate, readCookie: csrf }).logout({ endIdentityProviderSession: true })
    expect(order).toEqual(['DELETE', 'navigate /api/console/v0/auth/oidc/logout'])

    // A refused or failed revocation never leaves for the identity provider.
    const refused = vi.fn(async () => new Response(null, { status: 403 }))
    navigate.mockClear()
    await expect(createConsoleAuthClient({ mode: 'oidc', fetcher: refused, navigate, readCookie: csrf }).logout({ endIdentityProviderSession: true })).rejects.toBeInstanceOf(ConsoleAuthError)
    expect(navigate).not.toHaveBeenCalled()

    // Local, Bootstrap and BreakGlass sessions (no flag) and local-only modes keep the Console-only sign-out.
    await createConsoleAuthClient({ mode: 'breakglass', fetcher: vi.fn(async () => new Response(null, { status: 204 })), navigate, readCookie: csrf }).logout()
    await createConsoleAuthClient({ mode: 'local', fetcher: vi.fn(async () => new Response(null, { status: 204 })), navigate, readCookie: csrf }).logout({ endIdentityProviderSession: true })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('treats sign-out without a CSRF token as signed out once the session has ended', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 401 }))
    const auth = createConsoleAuthClient({ mode: 'local', fetcher, readCookie: () => '' })
    await expect(auth.logout()).resolves.toBeUndefined()
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/console/v0/auth/session', expect.objectContaining({ method: 'GET' }))
  })
})

describe('OK-214 ordinary local client boundary', () => {
  it('reports an enrolment-limited sign-in as MfaEnrolmentRequiredError and sends the CSRF token for enrolment', async () => {
    const auth = createConsoleAuthClient({ mode: 'local', fetcher: async () => new Response(JSON.stringify({ mfaEnrolmentRequired: true }), { status: 200 }) })
    await expect(auth.authenticateLocal({ username: 'reader', password: 'disposable-example-password', reason: '' })).rejects.toBeInstanceOf(MfaEnrolmentRequiredError)
    // Exceptional access never accepts the enrolment marker as a session.
    const bootstrap = createConsoleAuthClient({ mode: 'bootstrap', fetcher: async () => new Response(JSON.stringify({ mfaEnrolmentRequired: true }), { status: 200 }) })
    await expect(bootstrap.authenticateLocal({ username: 'b', password: 'p', reason: 'Emergency recovery attempt' })).rejects.not.toBeInstanceOf(MfaEnrolmentRequiredError)
    const token = 'a'.repeat(43)
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ secret: 'JBSWY3DP', otpauthUri: 'otpauth://totp/x?secret=JBSWY3DP' }), { status: 200 }))
    await expect(enrolMfa(fetcher, () => `__Host-ok_console_csrf=${token}`)).resolves.toMatchObject({ secret: 'JBSWY3DP' })
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/local-identity/mfa-enrol', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-CSRF-Token': token }) }))
    await expect(confirmMfa('123456', async () => new Response('{}', { status: 401 }), () => '')).rejects.toThrow('The code was not accepted')
    await expect(enrolMfa(async () => new Response(JSON.stringify({ secret: 'x', otpauthUri: 'https://evil.example' }), { status: 200 }), () => '')).rejects.toBeInstanceOf(ConsoleAuthError)
  })
  it('uses a separate same-origin login and accepts only the ordinary Local method', async () => {
    const ordinary = { ...localSession, data: { ...localSession.data, subject: { ...localSession.data.subject, method: 'Local', assurance: ['Password','LocalDevelopment'] } } }
    const fetcher = vi.fn(async () => new Response(JSON.stringify(ordinary), { status: 200 }))
    const auth = createConsoleAuthClient({mode:'local',fetcher})
    await expect(auth.authenticateLocal({username:'reader',password:'disposable-example-password',reason:''})).resolves.toMatchObject({method:'local',source:'Ordinary local account'})
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/local-identity/login',expect.objectContaining({credentials:'same-origin',method:'POST'}))
    const wrong = createConsoleAuthClient({mode:'local',fetcher:async()=>new Response(JSON.stringify(localSession))})
    await expect(wrong.authenticateLocal({username:'reader',password:'disposable-example-password',reason:''})).rejects.toBeInstanceOf(ConsoleAuthError)
  })
})

describe('one image: sign-in page from the installation\'s configured methods', () => {
  const methods = (patch: Partial<Record<'oidc' | 'local' | 'breakGlass' | 'bootstrap', boolean>>) => ({ oidc: false, local: false, breakGlass: false, bootstrap: false, ...patch })
  it('selects the existing page for each combination', () => {
    expect(runtimeAuthenticationMode(methods({ local: true }))).toBe('local')
    expect(runtimeAuthenticationMode(methods({ local: true, oidc: true }))).toBe('breakglass')
    expect(runtimeAuthenticationMode(methods({ oidc: true }))).toBe('oidc')
    expect(runtimeAuthenticationMode(methods({ oidc: true, breakGlass: true, local: true }))).toBe('breakglass')
    expect(runtimeAuthenticationMode(methods({ oidc: true, breakGlass: true }))).toBe('breakglass')
    expect(runtimeAuthenticationMode(methods({ bootstrap: true }))).toBe('bootstrap')
    expect(runtimeAuthenticationMode(methods({ bootstrap: true, local: true }))).toBe('local')
  })
  it('offers no federation the installation has not configured', () => {
    expect(runtimeAuthenticationMode(null)).toBe('local')
    expect(runtimeAuthenticationMode(methods({ breakGlass: true }))).toBe('local')
  })
})
