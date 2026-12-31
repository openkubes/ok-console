import { csrfToken } from '../auth/authClient'
import { localAccountsEnabled } from '../auth/authClient'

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

/**
 * ADR-046 amendment (final access model): Console-owned access assignments. Identity is the Console identity ID. One record
 * per namespace, or one "all namespaces (except protected)" record; the Kubernetes access level is Viewer or Editor.
 */
export type AccessLevel = 'Viewer' | 'Editor'
export type NamespaceStatus = { name: string, status: 'Applied' | 'Skipped' | 'Failed' | 'Removed', reason?: string }
export type AccessAssignment = {
  id: string, clusterId: string, clusterName: string, method: 'Local' | 'OIDC', identityId: string, scope: 'Namespace' | 'All', namespace: string | null,
  level: AccessLevel, serviceAccount: string, owner: 'console', state: 'Pending' | 'Applied' | 'Failed' | 'Revoking' | 'Revoked',
  serviceAccountStatus: string | null, namespaces: NamespaceStatus[], createdBy: string, createdAt: string, revokedAt?: string, revision: number,
  /** UAM-3a: removal requested (Revoking: Kubernetes removal not confirmed yet). */
  revocationRequestedAt?: string, subjectBound?: boolean,
  /** UAM-3b: the cluster-wide read of an all-namespaces record (Applied, Skipped, Failed or Removed, with a reason). */
  clusterRead?: { status: string, reason?: string },
}
/** UAM-3b: whether a cluster's access setup provides cluster-wide read (Ready), predates it (UpdateRequired) or was altered (Changed). */
export type ClusterReadSupport = 'Ready' | 'UpdateRequired' | 'Changed' | 'Unknown'
/** UAM-3a: a single sign-on user a Super Admin can assign (subjects.json entry or directory entry), under the identity they sign in as. */
export type FederatedAssignee = { identityId: string, displayName: string, source: 'configuration' | 'directory' }
/** An assignable namespace (never a protected one) and whether Editor may be granted there. */
export type AssignableNamespace = { name: string, editor: boolean, editorReason?: string }
/** Writer: NotConfigured (read-only), NotReady (temporarily unavailable) or Ready. fullAdministration: the owner's switch. */
export type AssignableCluster = { clusterId: string, clusterName: string, writer: 'NotConfigured' | 'NotReady' | 'Ready', namespaces: AssignableNamespace[],
  levels: AccessLevel[], fullAdministration: boolean, clusterRead?: ClusterReadSupport } & Partial<ClusterReadiness>
/** UAM-3a readiness (ADR-052 §16) of every activated cluster: state, reasons (stable codes) and the next action. */
export type ReadinessState = 'Ready' | 'NotSetUp' | 'WaitingForApproval' | 'Degraded'
export type ReadinessAction = 'setup' | 'renew' | 'approve' | 'egress' | 'owner' | 'none'
export type ClusterReadiness = { binding: 'Local' | 'Pull' | 'Outbound', state: ReadinessState, reasons: Array<{ reason: string, role?: 'issuer' | 'writer', cause?: string }>,
  action: ReadinessAction, source?: 'ProfileFile' | 'Console', apiServer?: string, audience?: string, credentialsExpireAt?: string, assignable: boolean }
export type AssignmentList = { assignments: AccessAssignment[], clusters: AssignableCluster[], protectedNamespaces?: string[], federatedUsers?: FederatedAssignee[],
  onboarding?: OnboardingView }
/** UAM-3a attended onboarding (ADR-052 §16.3): pending requests and Console-managed profiles; never a token or the code. */
export type OnboardingSubmission = { apiServer: string, caSha256: string, audience: string, issuerUid: string, writerUid: string, superAdminUid?: string,
  tokensExpireAt: string, checks: string[], changes?: string[] }
export type OnboardingRequest = { id: string, clusterId: string, kind: 'Setup' | 'Renew', state: 'Open' | 'Submitted', audience: string,
  superAdminClusterAdmin: boolean, createdAt: string, expiresAt: string, submission?: OnboardingSubmission, submissionLost?: boolean }
export type OnboardingProfile = { clusterId: string, generation: number, state: 'Active' | 'DisablePending', audience: string, apiServer: string,
  caSha256: string, approvedAt: string, disableRequestedAt?: string, fullAdministration?: boolean }
export type OnboardingView = { requests: OnboardingRequest[], profiles: OnboardingProfile[] }
export type Reauthentication = { password: string, code?: string }
export type OnboardingStart = { request: { id: string, clusterId: string, kind: 'Setup' | 'Renew', state: 'Open', audience: string, expiresAt: string },
  code: string, script: string }
/** UAM-3a: why a requested removal is not confirmed yet. */
export type RevocationPending = 'cluster-not-configured' | 'writer-not-configured' | 'writer-not-ready' | 'removal-unconfirmed'
export type MultiClusterAssignmentInput = { method: 'Local' | 'OIDC', identityId: string, clusterIds: string[], level: AccessLevel } &
  ({ namespaces: string[] } | { allNamespaces: true })
export type ClusterAssignmentResult = { clusterId: string, assignments?: AccessAssignment[], applied?: boolean, error?: string, status?: number }
export type AssignmentInput = { method: 'Local' | 'OIDC', identityId: string, clusterId: string, level: AccessLevel } &
  ({ namespaces: string[] } | { allNamespaces: true })

export const ASSIGNMENT_ERRORS: Record<string, string> = {
  FILE_OWNED: 'This user already has access to this cluster through the declarative (file/GitOps) mapping, which takes precedence. Change it there.',
  ALREADY_ASSIGNED: 'This user already has access in one of these namespaces (or in all namespaces) on this cluster. Remove it first to change the level.',
  WRITER_NOT_CONFIGURED: 'This cluster has no Console writer configured, so access is read-only here.',
  WRITER_NOT_READY: 'The cluster writer is not ready. Try again shortly.',
  PROTECTED_NAMESPACE: 'Protected namespaces (Kubernetes and platform system namespaces) cannot be assigned.',
  NAMESPACE_NOT_FOUND: 'One of the chosen namespaces no longer exists. Reload and choose again.',
  EDITOR_NOT_ALLOWED: 'Editor needs namespaces that enforce Pod Security "restricted" and whose default ServiceAccount has no grants. Choose Viewer or other namespaces.',
  NO_EFFECTIVE_NAMESPACE: 'No namespace on this cluster qualifies, so nothing was assigned: every namespace is protected, or for Editor none enforces Pod Security "restricted" with a default ServiceAccount that has no grants. Cluster-wide read needs the current access setup on this cluster (the cluster owner renews it).',
  // UAM-3b (OK-294 adjusted): Editor for all namespaces with nowhere to write would only be Viewer.
  NO_EDITOR_NAMESPACE: 'No namespace on this cluster qualifies for Editor (Pod Security "restricted", no ServiceAccount grants), so nothing was assigned. Assign Viewer for cluster-wide read, or Editor in namespaces that qualify.',
  UNKNOWN_IDENTITY: 'Choose an enabled user of this installation.',
  UNKNOWN_CLUSTER: 'That cluster is not available for direct assignment.',
  ACTOR_CHANGED: 'Your account changed meanwhile. Sign in again.',
  FAILED: 'This cluster could not be updated. Check its state, then try again.',
  IDENTITY_REASSIGNED: 'This user entry now belongs to another person at the identity provider, and the earlier person still has access on this cluster. Remove that access first; access never moves between people.',
  // UAM-3a onboarding.
  REAUTHENTICATION_REQUIRED: 'Confirm with your password (and authenticator code, if you use one).',
  FILE_PROFILE: 'This cluster’s Native Access comes from the profile file. Change it there; one credential source per cluster.',
  ONBOARDING_PENDING: 'An onboarding for this cluster is already in progress. Finish or reject it first.',
  CLUSTER_DISABLING: 'Native Access is being disabled on this cluster. Wait until it is disabled.',
  INVALID_AUDIENCE: 'Enter one token audience without spaces or commas.',
  NOT_PENDING: 'This request is no longer waiting. Reload the list.',
  SUBMISSION_LOST: 'The Console restarted after the submission, so its one-hour tokens are gone. Start again and have the owner run the new script.',
  REGISTRATION_CHANGED: 'The cluster registration changed after the submission. Start again.',
  PROFILE_INVALID: 'The submitted values do not form a valid profile for this cluster. Start again.',
  PROFILE_CHANGED: 'The cluster’s Native Access changed meanwhile. Reload the list.',
  CUSTODY_UNAVAILABLE: 'The Console could not store the credentials securely. Nothing was activated; try again.',
  NOT_ACTIVE: 'Native Access is not active on this cluster.',
  NOT_FOUND: 'That assignment is no longer active.',
  CHANGED: 'The assignment changed meanwhile. Reload the list.',
  // UAM-1 Console access grants.
  ACCESS_USER_INVALID: 'Choose a user.',
  ACCESS_USER_UNKNOWN: 'That user is no longer available. Reload and choose again.',
  ACCESS_CLUSTER_INVALID: 'Choose between one and 50 clusters.',
  ACCESS_NAMESPACE_INVALID: 'Choose all namespaces, or enter between one and 50 valid namespace names.',
  ACCESS_LEVEL_INVALID: 'Choose a role.',
  ACCESS_GRANT_INVALID: 'That access no longer exists. Reload the list.',
  ACCESS_GRANT_UNKNOWN: 'That access was already removed. Reload the list.',
  ACCESS_ACTOR_REFUSED: 'Your account changed meanwhile. Sign in again.',
  ACCESS_CHANGED: 'Another administrator changed this access at the same moment. Reload and try again.',
  ACCESS_NOT_PAUSED: 'Console access is already active. Reload the list.',
  ACCESS_OPTION_INVALID: 'That option could not be changed. Reload the list and try again.',
  MOVE_BLOCKED: 'This entry cannot move to Console management now. Reload the list to see why.',
  MOVE_NOT_CONFIGURED: 'This user is not in subjects.json. Reload the list and try again.',
}

// UAM-1 (ADR-Platform-052): Console resource access. Users are addressed by an opaque key; raw IdP subjects never reach the browser.
export type ConsoleAccessUser = { key: string, displayName: string, source: 'Local' | 'Federated', origins: Array<'local' | 'configuration' | 'signed-in'>,
  enabled: boolean, lastSignInAt?: string, email?: string, emailVerified?: boolean, seeAllClusters?: boolean,
  /** The identity Cluster access records use (Local account or configured single sign-on identity); absent otherwise. */
  nativeIdentity?: { method: 'Local' | 'OIDC', identityId: string },
  /** UAM-1 M6: present for a subjects.json entry: its permissions, why it cannot move to Console management (none: it can), and the move. */
  configuration?: { permissions: string[], seesAllClusters: boolean, blockers: MoveBlocker[], movedAt?: string } }
export type MoveBlocker = { code: 'MORE_THAN_CONSOLE_ACCESS', permissions: string[] }
  | { code: 'LESS_THAN_CONSOLE_ACCESS' | 'OTHER_TENANTS' | 'NATIVE_ACCESS' | 'NO_CONSOLE_ACCESS' | 'PAUSED' }
export type ConsoleAccessGrant = { id: string, user: string | null, displayName: string, source: 'Local' | 'Federated', clusterId: string,
  namespaceScope: 'All' | 'Selected', namespaces: string[], level: 'Viewer', state: 'Active' | 'Revoked', createdAt: string, revokedAt?: string }
export type ConsoleAccessPause = { differences: Array<'missing' | 'instance' | 'timeline' | 'database' | 'schema'>, recordedAt: string | null }
export type ConsoleAccessView = { users: ConsoleAccessUser[], grants: ConsoleAccessGrant[], levels: Array<'Viewer'>, paused?: ConsoleAccessPause }
// UAM-1 M2: `allClusters: true` (with no clusterIds) grants All clusters, including clusters registered later. Such a grant
// is listed with clusterId '*'.
export type ConsoleAccessInput = { user: string, namespaceScope: 'All' | 'Selected', namespaces: string[], level: 'Viewer' }
  & ({ clusterIds: string[], allClusters?: never } | { allClusters: true, clusterIds?: never })
export const ALL_CLUSTERS = '*'

export const localUsersEnabled = localAccountsEnabled

export class LocalUsersError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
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
    if (!response.ok) {
      // Assignment routes return a fixed reason code; everything else keeps the generic messages.
      let code: string | undefined
      try {
        const body = await response.json() as { error?: { code?: unknown } }
        code = typeof body?.error?.code === 'string' ? body.error.code : undefined
      } catch { code = undefined }
      // UAM-3a: a refused first renewal at approval (RENEWAL_<reason>) keeps the submission for a retry.
      const text = code && ASSIGNMENT_ERRORS[code] ? ASSIGNMENT_ERRORS[code]
        : code?.startsWith('RENEWAL_') ? 'The first credential renewal failed, so nothing was activated. Check that the Console reaches the API server, then approve again before the submission expires.'
          : message(response.status, conflict)
      throw new LocalUsersError(text, response.status, code)
    }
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
    // An older BFF, or one without direct management, answers 404: the panel is then hidden.
    assignments: async (): Promise<AssignmentList | undefined> => {
      try { return await request<AssignmentList>('assignments') } catch (failure) { if (failure instanceof LocalUsersError && failure.status === 404 && !(failure.code && failure.code in ASSIGNMENT_ERRORS)) return undefined; throw failure }
    },
    assign: (input: AssignmentInput) => request<{ assignments: AccessAssignment[], applied: boolean }>('assign-access', input),
    /** UAM-3a (D5): the same assignment on several explicitly named clusters, reported per cluster. */
    assignMany: (input: MultiClusterAssignmentInput) => request<{ results: ClusterAssignmentResult[] }>('assign-access', input),
    startOnboarding: (input: { clusterId: string, audience?: string, superAdminClusterAdmin?: boolean, reauthentication: Reauthentication }) =>
      request<OnboardingStart>('start-native-onboarding', input),
    approveOnboarding: (id: string, reauthentication: Reauthentication) =>
      request<{ clusterId: string, generation: number, state: 'Active', replaced: boolean }>('approve-native-onboarding', { id, reauthentication }),
    rejectOnboarding: (id: string) => request<{ id: string, state: 'Rejected' }>('reject-native-onboarding', { id }),
    disableNativeAccess: (clusterId: string, reauthentication: Reauthentication) =>
      request<{ clusterId: string, state: 'DisablePending', removalsRequested: number, kubeconfigsQueued: number }>('disable-native-access', { clusterId, reauthentication }),
    revokeAssignment: (id: string) => request<{ assignment: AccessAssignment, revoked: boolean, requested?: boolean, pending?: RevocationPending }>('revoke-access', { id }),
    // An older BFF answers 404: the Console access panel is then hidden.
    consoleAccess: async (): Promise<ConsoleAccessView | undefined> => {
      try { return await request<ConsoleAccessView>('console-access') } catch (failure) { if (failure instanceof LocalUsersError && failure.status === 404 && !failure.code) return undefined; throw failure }
    },
    grantConsoleAccess: (input: ConsoleAccessInput) => request<ConsoleAccessView & { granted: string[] }>('grant-console-access', input),
    revokeConsoleAccess: (id: string) => request<ConsoleAccessView & { revoked: string }>('revoke-console-access', { id }),
    resumeConsoleAccess: () => request<ConsoleAccessView & { resumed: true }>('resume-console-access', {}),
    setSeeAllClusters: (user: string, enabled: boolean) => request<ConsoleAccessView & { changed: boolean }>('set-console-access-option', { user, enabled }),
    moveToConsole: (user: string) => request<ConsoleAccessView & { moved: true }>('move-to-console', { user }),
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

// Founder D3: browser first-time setup. Whether the installation still needs its first Super Admin. Fails quietly to
// false: the ordinary sign-in stays available whenever the answer is unknown.
export const setupRequired = async (fetcher: typeof fetch = window.fetch.bind(window)) => {
  try {
    const response = await fetcher(`${ROOT}/setup-status`, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
    if (!response.ok) return false
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && (body as { setupRequired?: unknown }).setupRequired === true
  } catch { return false }
}

export const completeSetup = async (input: { code: string, username: string, password: string }, fetcher: typeof fetch = window.fetch.bind(window)) => {
  let response: Response
  try {
    response = await fetcher(`${ROOT}/setup`, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  } catch {
    throw new LocalUsersError('Setup is temporarily unavailable. Try again.', 503)
  }
  if (response.status === 400) throw new LocalUsersError('Use a username of 3-32 characters (a-z, 0-9, . _ -) and a password of at least 15 characters.', 400)
  if (response.status === 401) throw new LocalUsersError('The setup code is not valid or has expired. Create a new one and try again.', 401)
  if (response.status === 409) throw new LocalUsersError('The Console is already set up. Sign in instead.', 409)
  if (!response.ok) throw new LocalUsersError('Setup is temporarily unavailable. Try again.', response.status)
}
