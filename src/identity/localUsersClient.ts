import { csrfToken } from '../auth/authClient'

// OK-260: client for the existing Local Identity routes. Credentials and reset codes stay in memory only.
export type LocalUser = { id: string, username: string, enabled: boolean, administrator: boolean, superAdmin?: boolean, createdAt?: string, resetPending: boolean, mfaEnrolled?: boolean }
// lifetimeDays null means "Never expires".
// maxActiveCredentials (OK-262): active kubeconfigs per user and cluster; absent on an older BFF.
export type CredentialPolicy = { lifetimeDays: number | null, maxActiveCredentials?: number, updatedAt: string }
export type IssuedReset = { user: LocalUser, resetCode: string, resetExpiresAt: string }
export type Role = 'Reader' | 'Administrator' | 'Super Admin'
/** OK-214 S1: kubeconfig credential metadata. Tokens are never returned. */
export type KubeconfigCredential = {
  grantId: string, label?: string, issuedAt: string, expiresAt: string | null, lastUsedAt?: string, revokedAt?: string,
  state: 'Active' | 'Expired' | 'Revoked' | 'Replaced' | 'Inactive' | 'Pending' | 'RevocationPending' | 'CleanupRequired',
  kind?: 'native',
}

/** D3 directory: owner-controlled configuration, read-only. */
export type KubernetesAccount = { clusterId: string, clusterName: string, serviceAccount: string, namespace: string | null }
/** Mappings are joined on the server: no raw IdP subject IDs reach the browser. */
export type FederatedSubject = { identityId: string, displayName: string, providerId: string, permissions: string[], kubernetesAccounts: KubernetesAccount[] }
export type Directory = { federated: FederatedSubject[], localAccounts: (KubernetesAccount & { accountId: string })[] }

export const localUsersEnabled = ['local', 'local-oidc'].includes(String(import.meta.env.VITE_CONSOLE_AUTH_MODE))

export class LocalUsersError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'LocalUsersError'
  }
}

const ROOT = '/api/console/v0/local-identity'
const message = (status: number, conflict: string) =>
  status === 401 ? 'Your session ended. Sign in again.'
    : status === 403 ? 'This action requires the Administrator role.'
      : status === 409 ? conflict
        : status === 400 ? 'Check the entered values and try again.'
          : 'User management is temporarily unavailable. Try again.'

export const createLocalUsersClient = ({ fetcher = window.fetch.bind(window), readCookie = () => document.cookie }: {
  fetcher?: typeof fetch, readCookie?: () => string,
} = {}) => {
  const request = async <T>(operation: string, body?: object, conflict = 'This change is not allowed for this account.'): Promise<T> => {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (body) {
      headers['Content-Type'] = 'application/json'
      const token = csrfToken(readCookie())
      if (token) headers['X-CSRF-Token'] = token
    }
    let response: Response
    try {
      response = await fetcher(`${ROOT}/${operation}`, { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers, ...(body ? { body: JSON.stringify(body) } : {}) })
    } catch {
      throw new LocalUsersError(message(503, conflict), 503)
    }
    if (!response.ok) throw new LocalUsersError(message(response.status, conflict), response.status)
    return await response.json() as T
  }
  return {
    list: async () => (await request<{ users: LocalUser[] }>('list')).users,
    // An older BFF without the directory answers 404: the directory then shows Local accounts only.
    directory: async (): Promise<Directory | undefined> => {
      try { return await request<Directory>('directory') } catch (failure) { if (failure instanceof LocalUsersError && failure.status === 404) return undefined; throw failure }
    },
    create: (username: string, role: Role) => request<IssuedReset>('create', { username, consoleReader: true, administrator: role !== 'Reader' }, 'That username is already taken or the account limit is reached.'),
    setRole: (id: string, role: Role) => request<{ user: LocalUser }>('set-role', { id, role }, 'The last enabled administrator or Super Admin and your own account cannot be demoted.'),
    policy: async () => (await request<{ policy: CredentialPolicy }>('policy')).policy,
    setPolicy: async (lifetimeDays: number | null, maxActiveCredentials?: number) =>
      (await request<{ policy: CredentialPolicy }>('set-policy', { lifetimeDays, ...(maxActiveCredentials === undefined ? {} : { maxActiveCredentials }) })).policy,
    disable: (id: string) => request<{ user: LocalUser }>('disable', { id }, 'The last enabled administrator or Super Admin cannot be disabled.'),
    enable: (id: string) => request<IssuedReset>('enable', { id }, 'This account is already enabled.'),
    reset: (id: string) => request<IssuedReset>('reset', { id }, 'Enable the account first. Use Change password for your own account.'),
    resetMfa: (id: string) => request<{ user: LocalUser }>('reset-mfa', { id }, 'Your own authenticator is reset by another administrator.'),
    credentials: (id: string) => request<{ user: LocalUser, credentials: KubeconfigCredential[] }>('credentials', { id }, 'Only a Super Admin can manage a Super Admin\'s credentials.'),
    revokeCredential: (id: string, grantId: string) => request<{ user: LocalUser, credentials: KubeconfigCredential[] }>('revoke-credential', { id, grantId },
      'Only a Super Admin can manage a Super Admin\'s credentials.'),
    changePassword: (currentPassword: string, newPassword: string) => request<{ changed: true }>('change-password', { currentPassword, newPassword }, 'Your account changed meanwhile. Sign in again.'),
  }
}

// Public: no session. Generic failures, so the form reveals nothing about accounts or codes.
export const redeemResetCode = async (input: { username: string, code: string, password: string }, fetcher: typeof fetch = window.fetch.bind(window)) => {
  let response: Response
  try {
    response = await fetcher(`${ROOT}/redeem`, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  } catch {
    throw new LocalUsersError('Setting the password is temporarily unavailable. Try again.', 503)
  }
  if (response.status === 400) throw new LocalUsersError('Use a password of at least 15 characters.', 400)
  if (response.status === 401) throw new LocalUsersError('The username or code is not valid, or the code has expired. Ask an administrator for a new code.', 401)
  if (!response.ok) throw new LocalUsersError('Setting the password is temporarily unavailable. Try again.', response.status)
}
