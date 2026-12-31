import type { PrototypeSession } from './AuthEntry'
import { readInstallation, type AuthenticationMethods } from '../installation'

export type AuthMode = 'prototype' | 'oidc' | 'bootstrap' | 'breakglass' | 'local' | 'local-oidc'

export type LocalAccessCredentials = {
  username: string
  password: string
  reason: string
  /** Ordinary Local sign-in: the current authenticator (TOTP) code. */
  code?: string
}

export class ConsoleAuthError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
    this.name = 'ConsoleAuthError'
  }
}

/** The password was accepted but the account has no authenticator yet: the session only allows enrolment. */
export class MfaEnrolmentRequiredError extends ConsoleAuthError {
  constructor() {
    super('Enrol an authenticator to continue.', false)
    this.name = 'MfaEnrolmentRequiredError'
  }
}

export type MfaEnrolment = { secret: string, otpauthUri: string, issuer: string, account: string }

export type ConsoleAuthClient = {
  mode: AuthMode
  restoreSession: () => Promise<PrototypeSession | null>
  startOidc: () => void
  authenticateLocal: (credentials: LocalAccessCredentials, method?: 'Local') => Promise<PrototypeSession>
  /** endIdentityProviderSession (F-3): after a confirmed revocation, also end the federated IdP session. */
  logout: (options?: { endIdentityProviderSession?: boolean }) => Promise<void>
}

const API_ROOT = '/api/console/v0'
// The isolated, loopback-only demo never reads or overwrites a real Console cookie.
const CSRF_COOKIE = import.meta.env.DEV && import.meta.env.MODE === 'skills-local'
  ? 'ok270_fixture_owner' : '__Host-ok_console_csrf'

const sessionProjection = (value: unknown): PrototypeSession => {
  const response = value as {
    apiVersion?: unknown
    kind?: unknown
    data?: {
      subject?: { displayName?: unknown, provider?: unknown, method?: unknown, assurance?: unknown }
      session?: { absoluteExpiresAt?: unknown }
      permissions?: unknown
    }
  }
  const subject = response.data?.subject
  const permissions = response.data?.permissions
  const absoluteExpiresAt = response.data?.session?.absoluteExpiresAt
  if (response.apiVersion !== 'auth.console.openkubes.io/v0alpha1'
    || response.kind !== 'ConsoleSession'
    || typeof subject?.displayName !== 'string'
    || typeof subject.provider !== 'string'
    || !['OIDC', 'Bootstrap', 'BreakGlass', 'Local'].includes(String(subject.method))
    || !Array.isArray(subject.assurance)
    || !subject.assurance.every((item) => typeof item === 'string')
    || typeof absoluteExpiresAt !== 'string'
    || !Number.isFinite(Date.parse(absoluteExpiresAt))) {
    throw new ConsoleAuthError('The authentication service returned an incompatible session.', false)
  }
  return {
    method: subject.method === 'OIDC' ? 'oidc' : 'local',
    ...(subject.method === 'Bootstrap' || subject.method === 'BreakGlass' ? { exceptionalMethod: subject.method } : {}),
    // F07: what the server granted this session, as published by consoleSessionProjection. Missing or malformed: none.
    permissions: Array.isArray(permissions) ? permissions.filter((item): item is string => typeof item === 'string') : [],
    identity: subject.displayName,
    source: subject.method === 'OIDC' ? subject.provider : subject.method === 'Local' ? 'Ordinary local account' : `${subject.method} local account`,
    assurance: subject.assurance.join(' · '),
    expiresIn: `Until ${new Date(absoluteExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
  }
}

export const csrfToken = (cookieHeader: string) => {
  const values = cookieHeader.split(';').map((item) => item.trim()).filter((item) => item.startsWith(`${CSRF_COOKIE}=`))
  if (values.length !== 1) return null
  const value = values[0].slice(CSRF_COOKIE.length + 1)
  return /^[A-Za-z0-9_-]{40,128}$/.test(value) ? value : null
}

export const createConsoleAuthClient = ({
  mode,
  fetcher = window.fetch.bind(window),
  navigate = (url: string) => window.location.assign(url),
  readCookie = () => document.cookie,
}: {
  mode: AuthMode
  fetcher?: typeof fetch
  navigate?: (url: string) => void
  readCookie?: () => string
}): ConsoleAuthClient => {
  let stopActivity = () => {}
  const sessionFrom = (value: unknown, expectedLocalMethod?: string) => {
    const session = sessionProjection(value)
    const subjectMethod = (value as { data?: { subject?: { method?: unknown } } }).data?.subject?.method
    if (expectedLocalMethod && (session.method !== 'local' || subjectMethod !== expectedLocalMethod)) {
      throw new ConsoleAuthError('The authentication service returned an incompatible session.', false)
    }
    stopActivity()
    if ((value as { data?: { activityRequired?: boolean } }).data?.activityRequired === true) {
      const sessionCsrf = csrfToken(readCookie())
      let lastSent = -Infinity
      let inFlight = false
      const events = ['pointerdown', 'keydown'] as const
      const activity = async (event: Event) => {
        if (!event.isTrusted || document.hidden || !sessionCsrf || inFlight || performance.now() - lastSent < 15000) return
        if (csrfToken(readCookie()) !== sessionCsrf) { stopActivity(); return }
        inFlight = true
        lastSent = performance.now()
        try {
          const reply = await fetcher(`${API_ROOT}/auth/session/activity`, {
            method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': sessionCsrf },
          })
          if (reply.status === 401 && csrfToken(readCookie()) === sessionCsrf) stopActivity()
        } catch { /* An unavailable service cannot extend the session. */ }
        finally { inFlight = false }
      }
      for (const event of events) document.addEventListener(event, activity)
      stopActivity = () => { for (const event of events) document.removeEventListener(event, activity) }
    }
    return session
  }
  return {
    mode,
    restoreSession: async () => {
      if (mode === 'prototype') return null
      let response: Response
      try {
        response = await fetcher(`${API_ROOT}/auth/session`, {
          method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' },
        })
      } catch {
        throw new ConsoleAuthError('The authentication service is unavailable.', true)
      }
      if (response.status === 401) { stopActivity(); return null }
      if (!response.ok) throw new ConsoleAuthError('The authentication service is unavailable.', response.status >= 500)
      try {
        return sessionFrom(await response.json())
      } catch (error) {
        if (error instanceof ConsoleAuthError) throw error
        throw new ConsoleAuthError('The authentication service returned an incompatible session.', false)
      }
    },
    startOidc: () => {
      if (mode !== 'oidc' && mode !== 'breakglass' && mode !== 'local-oidc') return
      navigate(`${API_ROOT}/auth/oidc/start`)
    },
    authenticateLocal: async (credentials, method) => {
      const ordinary = mode === 'local' || mode === 'local-oidc' || (mode === 'breakglass' && method === 'Local')
      if (mode !== 'bootstrap' && mode !== 'breakglass' && !ordinary) {
        throw new ConsoleAuthError('Exceptional local access is not enabled.', false)
      }
      let response: Response
      try {
        response = await fetcher(ordinary ? `${API_ROOT}/local-identity/login` : `${API_ROOT}/auth/local`, {
          method: 'POST', credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(credentials),
        })
      } catch {
        throw new ConsoleAuthError('Exceptional local access is temporarily unavailable.', true)
      }
      if (response.status === 401 || response.status === 403) {
        throw new ConsoleAuthError('Exceptional local access was rejected.', false)
      }
      if (!response.ok) {
        throw new ConsoleAuthError('Exceptional local access is temporarily unavailable.', response.status >= 500)
      }
      try {
        const value = await response.json()
        if (ordinary && (value as { mfaEnrolmentRequired?: unknown }).mfaEnrolmentRequired === true) throw new MfaEnrolmentRequiredError()
        const expectedMethod = ordinary ? 'Local' : mode === 'bootstrap' ? 'Bootstrap' : 'BreakGlass'
        return sessionFrom(value, expectedMethod)
      } catch (error) {
        if (error instanceof ConsoleAuthError) throw error
        throw new ConsoleAuthError('The authentication service returned an incompatible session.', false)
      }
    },
    logout: async (options) => {
      if (mode === 'prototype') return
      // F-3: the Console session is revoked first; only then does the browser leave for the identity provider.
      const federated = options?.endIdentityProviderSession === true && (mode === 'oidc' || mode === 'breakglass' || mode === 'local-oidc')
      const endIdentityProviderSession = () => { if (federated) navigate(`${API_ROOT}/auth/oidc/logout`) }
      const token = csrfToken(readCookie())
      if (!token) {
        // The CSRF cookie expires together with the session, so a missing token usually means the session has already
        // ended. Only a session the server still recognises needs the token-protected sign-out.
        let current: Response
        try {
          current = await fetcher(`${API_ROOT}/auth/session`, { method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } })
        } catch {
          throw new ConsoleAuthError('Sign-out could not reach the authentication service.', true)
        }
        if (current.status === 401) { stopActivity(); endIdentityProviderSession(); return }
        throw new ConsoleAuthError('The session cannot be signed out safely. Refresh and try again.', true)
      }
      let response: Response
      try {
        response = await fetcher(`${API_ROOT}/auth/session`, {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { 'X-CSRF-Token': token },
        })
      } catch {
        throw new ConsoleAuthError('Sign-out could not reach the authentication service.', true)
      }
      if (response.status === 204 || response.status === 401) { stopActivity(); endIdentityProviderSession(); return }
      if (response.status === 503) {
        const body = await response.json().catch(() => null)
        if (body?.kind === 'SecurityError' && body.error?.code === 'SESSION_REVOKED_AUDIT_FAILED') { stopActivity(); endIdentityProviderSession(); return }
      }
      throw new ConsoleAuthError('The authentication service did not confirm sign-out.', response.status >= 500)
    },
  }
}

const configuredMode = import.meta.env.VITE_CONSOLE_AUTH_MODE
const liveModes: AuthMode[] = ['oidc', 'bootstrap', 'breakglass', 'local', 'local-oidc']
if (configuredMode && configuredMode !== 'prototype' && configuredMode !== 'runtime' && !liveModes.includes(configuredMode as AuthMode)) {
  throw new Error('VITE_CONSOLE_AUTH_MODE must be prototype, runtime, oidc, bootstrap, breakglass, local, or local-oidc.')
}

// "runtime": one image for every installation. The sign-in methods come from the installation data the BFF writes
// into index.html, read from the settings it enforces, and select the existing sign-in page: with OIDC the federated
// entry page (OpenKubes Identity, Local account button, break-glass section), otherwise the Local sign-in.
export const runtimeAuthenticationMode = (methods: AuthenticationMethods | null): AuthMode =>
  methods?.oidc && (methods.breakGlass || methods.local) ? 'breakglass'
    : methods?.oidc ? 'oidc'
      : methods?.bootstrap && !methods.local ? 'bootstrap'
        : 'local'
const runtimeMethods = configuredMode === 'runtime' ? readInstallation().authentication : null
export const consoleAuthMode: AuthMode = configuredMode === 'runtime' ? runtimeAuthenticationMode(runtimeMethods)
  : liveModes.includes(configuredMode as AuthMode) ? configuredMode as AuthMode : 'prototype'
// Ordinary Local accounts (sign-in, first setup, user management).
export const localAccountsEnabled = configuredMode === 'runtime' ? (runtimeMethods ? runtimeMethods.local : true)
  : consoleAuthMode === 'local' || consoleAuthMode === 'local-oidc'
// The break-glass / bootstrap entry on the federated page: only when the installation configures it.
export const exceptionalAccessEnabled = configuredMode !== 'runtime' || runtimeMethods?.breakGlass === true || runtimeMethods?.bootstrap === true
export const consoleAuth = createConsoleAuthClient({ mode: consoleAuthMode })

// Local MFA enrolment, with the enrolment-limited session from sign-in. The secret is shown once and kept in memory only.
const enrolmentRequest = async (operation: 'mfa-enrol' | 'mfa-confirm', body: object, fetcher: typeof fetch, readCookie: () => string) => {
  const token = csrfToken(readCookie())
  let response: Response
  try {
    response = await fetcher(`${API_ROOT}/local-identity/${operation}`, {
      method: 'POST', credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(token ? { 'X-CSRF-Token': token } : {}) },
      body: JSON.stringify(body),
    })
  } catch {
    throw new ConsoleAuthError('Authenticator enrolment is temporarily unavailable.', true)
  }
  if (response.status === 401 || response.status === 403) {
    throw new ConsoleAuthError(operation === 'mfa-confirm' ? 'The code was not accepted. Check the authenticator and try the next code.' : 'Your sign-in expired. Sign in again.', false)
  }
  if (!response.ok) throw new ConsoleAuthError('Authenticator enrolment is temporarily unavailable.', response.status >= 500)
  return response.json() as Promise<unknown>
}

export const enrolMfa = async (fetcher: typeof fetch = window.fetch.bind(window), readCookie = () => document.cookie): Promise<MfaEnrolment> => {
  const value = await enrolmentRequest('mfa-enrol', {}, fetcher, readCookie) as Partial<MfaEnrolment>
  if (typeof value.secret !== 'string' || typeof value.otpauthUri !== 'string' || !value.otpauthUri.startsWith('otpauth://totp/')) {
    throw new ConsoleAuthError('The authentication service returned an incompatible response.', false)
  }
  return { secret: value.secret, otpauthUri: value.otpauthUri, issuer: String(value.issuer ?? ''), account: String(value.account ?? '') }
}

export const confirmMfa = async (code: string, fetcher: typeof fetch = window.fetch.bind(window), readCookie = () => document.cookie) => {
  await enrolmentRequest('mfa-confirm', { code }, fetcher, readCookie)
}
