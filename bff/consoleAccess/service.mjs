// UAM-1 M1 (ADR-Platform-052): Console resource access managed in the Console.
//
// The primary use case: an administrator selects a Local or federated user, one or more clusters, all or selected
// namespaces, and the Viewer role. The grant is stored in PostgreSQL, audited, and read for every authorization decision,
// so it applies on the next request without a restart or a Secret edit. It decides only what the Console shows; it never
// creates Kubernetes RBAC and never issues a kubeconfig (Native Access stays separately managed).
//
// Raw IdP subject identifiers never leave the server: the browser addresses users by an opaque key.
//
// UAM-1 M2: a grant can cover All clusters (stored as cluster '*'), which includes clusters activated later. The per-user
// See all clusters option shows display-only status rows for the clusters the user has no access to (the v1.2.7
// visibility.all rows); it never grants resource access. Both give nothing while Console access is paused.

import { ALL_CLUSTERS } from './store.mjs'

export const CONSOLE_ACCESS_LEVELS = Object.freeze(['Viewer'])
// What a session with at least one active grant may additionally do: read the Console views (the Reader permission set).
// Never inventory.all, never an administrative permission: the release filter still limits every row to the grants.
export const CONSOLE_ACCESS_PERMISSIONS = Object.freeze(['platform.read', 'clusters.read', 'evidence.read'])
export const MAX_CLUSTERS_PER_GRANT = 50
export const MAX_NAMESPACES_PER_GRANT = 50
const LOCAL_PROVIDER = 'installation-local'
const CLUSTER_ID = /^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CONFIG_KEY = /^config:[A-Za-z0-9._:@-]{1,200}$/

export class ConsoleAccessError extends Error {
  constructor(status, code) { super('The Console access request could not be completed.'); this.status = status; this.code = code }
}

const invalid = (code) => new ConsoleAccessError(400, code)

/** A bounded, printable display string from an ID token claim, or undefined. */
export const claimText = (value, max = 255) => {
  if (typeof value !== 'string') return undefined
  // Control characters, including line separators, are removed; the result is trimmed and bounded.
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, max)
  return text.length ? text : undefined
}

export const displayNameFromClaims = (claims) => claimText(claims.name) ?? claimText(claims.preferred_username) ?? 'Federated user'

export const emailFromClaims = (claims) => {
  if (claims.email_verified !== true) return null
  const email = claimText(claims.email, 320)
  return email && email === claims.email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null
}

/**
 * Validates one grant request from the browser. Clusters and namespaces are deduplicated and sorted. `allClusters: true`
 * (without clusterIds) grants All clusters, including clusters activated later.
 */
export function parseGrantInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('ACCESS_INPUT_INVALID')
  if (typeof input.user !== 'string' || input.user.length > 220) throw invalid('ACCESS_USER_INVALID')
  if (input.allClusters !== undefined && input.allClusters !== true) throw invalid('ACCESS_CLUSTER_INVALID')
  if (input.allClusters === true) {
    if (input.clusterIds !== undefined && !(Array.isArray(input.clusterIds) && input.clusterIds.length === 0)) throw invalid('ACCESS_CLUSTER_INVALID')
  } else if (!Array.isArray(input.clusterIds) || input.clusterIds.length < 1 || input.clusterIds.length > MAX_CLUSTERS_PER_GRANT ||
    !input.clusterIds.every(id => typeof id === 'string' && CLUSTER_ID.test(id))) throw invalid('ACCESS_CLUSTER_INVALID')
  if (!CONSOLE_ACCESS_LEVELS.includes(input.level)) throw invalid('ACCESS_LEVEL_INVALID')
  if (input.namespaceScope === 'All') {
    if (input.namespaces !== undefined && !(Array.isArray(input.namespaces) && input.namespaces.length === 0)) throw invalid('ACCESS_NAMESPACE_INVALID')
  } else if (input.namespaceScope === 'Selected') {
    if (!Array.isArray(input.namespaces) || input.namespaces.length < 1 || input.namespaces.length > MAX_NAMESPACES_PER_GRANT ||
      !input.namespaces.every(name => typeof name === 'string' && NAMESPACE.test(name))) throw invalid('ACCESS_NAMESPACE_INVALID')
  } else throw invalid('ACCESS_NAMESPACE_INVALID')
  return {
    user: input.user,
    clusterIds: input.allClusters === true ? [ALL_CLUSTERS] : [...new Set(input.clusterIds)].sort(),
    namespaceScope: input.namespaceScope,
    namespaces: input.namespaceScope === 'All' ? [] : [...new Set(input.namespaces)].sort(),
    level: input.level,
  }
}

/** The grants of one session in the shape the release filter reads. */
export const effectiveGrants = rows => rows.map(row => ({
  clusterId: row.cluster_id, namespaceScope: row.namespace_scope, namespaces: [...row.namespaces], level: row.level,
}))

// UAM-1 M6 (ADR-Platform-052 §10): what a subjects.json entry may carry to move to Console management without any change
// of effective access (F3). Console access always gives exactly CONSOLE_ACCESS_PERMISSIONS within its grants; See all
// clusters reproduces the display permission the runtime names (visibilityPermission; the literal stays pinned to its
// module). Everything else (inventory.all, settings, registration) has no Console access equivalent, so such an entry
// stays in subjects.json.

/**
 * @param store       createConsoleAccessStore
 * @param providerId  the configured OIDC provider (federated users), or undefined without OIDC
 * @param configured  () => configuration-owned federated subjects (subjects.json; federatedEntries shape)
 * @param localAccounts async () => [{ id, username, enabled }]
 * @param tenantId    the installation tenant (a movable entry lists exactly this tenant)
 * @param assignedIdentities async () => Set of configured identity IDs that hold any Native Access (file, Console or
 *   Local Gateway). Native Access is keyed by that identity, so such an entry stays. Unknown (throws) blocks every move.
 * @param visibilityPermission the display permission See all clusters reproduces; absent, an entry carrying it stays
 */
export function createConsoleAccess({ store, providerId, configured = () => [], localAccounts = async () => [], tenantId, assignedIdentities = async () => new Set(), visibilityPermission }) {
  const MOVABLE_PERMISSIONS = new Set([...CONSOLE_ACCESS_PERMISSIONS, ...(visibilityPermission ? [visibilityPermission] : [])])
  const seesAllClusters = (subject) => Boolean(visibilityPermission) && subject.permissions.includes(visibilityPermission)
  const configuredSubjects = () => (configured() ?? []).filter(item => item.providerId === providerId)

  /** Every user an administrator can assign, merged by provider and subject. Keys are opaque to the browser. */
  async function directory() {
    const users = new Map()
    const add = (principal, view) => {
      const id = `${principal.providerId}\u0000${principal.subjectId}`
      const existing = users.get(id)
      users.set(id, existing ? { ...existing, view: { ...existing.view, ...view, origins: [...new Set([...existing.view.origins, ...view.origins])] } }
        : { principal, view })
    }
    for (const account of await localAccounts()) {
      add({ method: 'Local', providerId: LOCAL_PROVIDER, subjectId: account.id },
        { key: `local:${account.id}`, displayName: account.username, source: 'Local', origins: ['local'], enabled: account.enabled !== false,
          nativeIdentity: { method: 'Local', identityId: account.id } })
    }
    if (providerId) {
      for (const subject of configuredSubjects()) {
        add({ method: 'OIDC', providerId, subjectId: subject.subjectId },
          { key: `config:${subject.identityId}`, displayName: subject.displayName, source: 'Federated', origins: ['configuration'], enabled: true,
            // UAM-1 M4: the identity Cluster access (Native Access) records use, so both are shown per user. Kept after sign-in.
            nativeIdentity: { method: 'OIDC', identityId: subject.identityId } })
      }
      for (const row of await store.federatedUsers()) {
        if (row.provider_id !== providerId) continue
        // A signed-in entry is the canonical key; configuration-owned entries keep their display name.
        const existing = users.get(`${providerId}\u0000${row.subject_id}`)
        add({ method: 'OIDC', providerId, subjectId: row.subject_id }, {
          key: `oidc:${row.id}`, displayName: existing?.view.displayName ?? row.display_name, source: 'Federated', origins: ['signed-in'],
          enabled: row.state === 'Active', lastSignInAt: new Date(row.last_sign_in_at).toISOString(),
          ...(row.verified_email ? { email: row.verified_email, emailVerified: true } : {}),
          // UAM-3a: a directory user's Native Access is keyed by its directory entry (a configuration-mapped one keeps its own).
          ...(existing ? {} : { nativeIdentity: { method: 'OIDC', identityId: `oidc-user-${row.id}` } }),
        })
      }
    }
    return [...users.values()]
  }

  async function resolve(key) {
    if (key.startsWith('local:') && UUID.test(key.slice(6))) {
      const account = (await localAccounts()).find(item => item.id === key.slice(6))
      return account ? { method: 'Local', providerId: LOCAL_PROVIDER, subjectId: account.id } : undefined
    }
    if (!providerId) return undefined
    if (key.startsWith('oidc:') && UUID.test(key.slice(5))) {
      const row = (await store.federatedUsers()).find(item => item.id === key.slice(5) && item.provider_id === providerId)
      return row ? { method: 'OIDC', providerId, subjectId: row.subject_id } : undefined
    }
    if (CONFIG_KEY.test(key)) {
      const subject = configuredSubjects().find(item => `config:${item.identityId}` === key)
      return subject ? { method: 'OIDC', providerId, subjectId: subject.subjectId } : undefined
    }
    return undefined
  }

  const keyOf = (users, row) => users.find(user => user.principal.providerId === row.provider_id && user.principal.subjectId === row.subject_id)?.view
  const principalKey = (providerIdValue, subjectId) => `${providerIdValue}\u0000${subjectId}`

  /** Why one subjects.json entry cannot move to Console management now (empty: it can). */
  const moveBlockers = (subject, { active, assigned, paused }) => {
    const blockers = []
    const beyond = subject.permissions.filter(permission => !MOVABLE_PERMISSIONS.has(permission))
    if (beyond.length) blockers.push({ code: 'MORE_THAN_CONSOLE_ACCESS', permissions: beyond })
    if (CONSOLE_ACCESS_PERMISSIONS.some(permission => !subject.permissions.includes(permission))) blockers.push({ code: 'LESS_THAN_CONSOLE_ACCESS' })
    if (subject.tenantIds.length !== 1 || subject.tenantIds[0] !== tenantId) blockers.push({ code: 'OTHER_TENANTS' })
    if (!assigned || assigned.has(subject.identityId)) blockers.push({ code: 'NATIVE_ACCESS' })
    if (!active.has(principalKey(subject.providerId, subject.subjectId))) blockers.push({ code: 'NO_CONSOLE_ACCESS' })
    if (paused) blockers.push({ code: 'PAUSED' })
    return blockers
  }
  const assignedOrNull = async () => { try { return await assignedIdentities() } catch { return null } }

  return {
    async view() {
      const users = await directory()
      const options = await store.listOptions()
      const seeAll = new Set(options.filter(row => row.see_all_clusters).map(row => principalKey(row.provider_id, row.subject_id)))
      const moved = new Map(options.filter(row => row.moved_at).map(row => [principalKey(row.provider_id, row.subject_id), new Date(row.moved_at).toISOString()]))
      const rows = await store.list()
      const grants = rows.map(row => {
        const user = keyOf(users, row)
        return {
          id: row.id, user: user?.key ?? null, displayName: user?.displayName ?? 'Unknown user', source: row.method === 'Local' ? 'Local' : 'Federated',
          clusterId: row.cluster_id, namespaceScope: row.namespace_scope, namespaces: [...row.namespaces], level: row.level, state: row.state,
          createdAt: new Date(row.created_at).toISOString(), ...(row.revoked_at ? { revokedAt: new Date(row.revoked_at).toISOString() } : {}),
        }
      })
      const fence = await store.fence()
      const active = new Set(rows.filter(row => row.state === 'Active').map(row => principalKey(row.provider_id, row.subject_id)))
      const assigned = await assignedOrNull()
      const configuredBy = new Map(configuredSubjects().map(subject => [principalKey(subject.providerId, subject.subjectId), subject]))
      const configuration = (user) => {
        const id = principalKey(user.principal.providerId, user.principal.subjectId)
        const subject = configuredBy.get(id)
        if (!subject) return {}
        return { configuration: { permissions: [...subject.permissions], seesAllClusters: seesAllClusters(subject), blockers: moveBlockers(subject, { active, assigned, paused: fence.paused }),
          ...(moved.has(id) ? { movedAt: moved.get(id) } : {}) } }
      }
      return { users: users.map(user => ({ ...user.view, seeAllClusters: seeAll.has(principalKey(user.principal.providerId, user.principal.subjectId)), ...configuration(user) })),
        grants, levels: [...CONSOLE_ACCESS_LEVELS],
        ...(fence.paused ? { paused: { differences: fence.differences, recordedAt: fence.recordedAt ? new Date(fence.recordedAt).toISOString() : null } } : {}) }
    },

    /** After a database recovery: a Super Admin has reviewed the grants and resumes Console access on this database. */
    async resume(actor, correlationId) {
      if (!(await store.fence()).paused) throw new ConsoleAccessError(409, 'ACCESS_NOT_PAUSED')
      await store.resume({ actorId: actor.id, correlationId, authorize: actor.current })
      return { resumed: true, ...(await this.view()) }
    },

    async grant(actor, input, correlationId) {
      const request = parseGrantInput(input)
      const principal = await resolve(request.user)
      if (!principal) throw new ConsoleAccessError(404, 'ACCESS_USER_UNKNOWN')
      let rows
      try {
        rows = await store.grant({ ...principal, clusterIds: request.clusterIds, namespaceScope: request.namespaceScope,
          namespaces: request.namespaces, level: request.level }, { actorId: actor.id, correlationId, authorize: actor.current })
      } catch (error) {
        // Another administrator granted the same user and cluster at the same moment: nothing was written here.
        if (error?.code === '23505') throw new ConsoleAccessError(409, 'ACCESS_CHANGED')
        throw error
      }
      return { granted: rows.map(row => row.id), ...(await this.view()) }
    },

    /** Switches the See all clusters option of one user (display-only status rows; never resource access). */
    async setSeeAllClusters(actor, input, correlationId) {
      if (!input || typeof input !== 'object' || typeof input.user !== 'string' || input.user.length > 220) throw invalid('ACCESS_USER_INVALID')
      if (typeof input.enabled !== 'boolean') throw invalid('ACCESS_OPTION_INVALID')
      const principal = await resolve(input.user)
      if (!principal) throw new ConsoleAccessError(404, 'ACCESS_USER_UNKNOWN')
      const current = await store.optionsFor(principal)
      const changed = (current?.see_all_clusters === true) === input.enabled ? false
        : await store.setSeeAllClusters({ ...principal, enabled: input.enabled }, { actorId: actor.id, correlationId, authorize: actor.current })
      return { changed, ...(await this.view()) }
    },

    /**
     * UAM-1 M6: moves a subjects.json entry to Console management after checking that the Console reproduces its
     * effective access exactly (F3). Audited; changes no grant. The entry keeps applying until it is removed from
     * subjects.json; the user then signs in as a Console-managed user with the same access.
     */
    async moveToConsole(actor, input, correlationId) {
      if (!input || typeof input !== 'object' || typeof input.user !== 'string' || input.user.length > 220) throw invalid('ACCESS_USER_INVALID')
      const principal = await resolve(input.user)
      if (!principal) throw new ConsoleAccessError(404, 'ACCESS_USER_UNKNOWN')
      const subject = principal.method === 'OIDC' && configuredSubjects().find(item => item.subjectId === principal.subjectId)
      if (!subject) throw new ConsoleAccessError(409, 'MOVE_NOT_CONFIGURED')
      const fence = await store.fence()
      const active = new Set((await store.activeFor(principal)).length ? [principalKey(principal.providerId, principal.subjectId)] : [])
      const blockers = moveBlockers(subject, { active, assigned: await assignedOrNull(), paused: fence.paused })
      if (blockers.length) throw Object.assign(new ConsoleAccessError(409, 'MOVE_BLOCKED'), { blockers })
      try {
        await store.move({ ...principal, seeAllClusters: seesAllClusters(subject) }, { actorId: actor.id, correlationId, authorize: actor.current })
      } catch (error) {
        // Removed or paused between the check and the transaction: nothing was written.
        if (error?.code === 'MOVE_NO_CONSOLE_ACCESS' || error?.code === 'ACCESS_PAUSED') throw new ConsoleAccessError(409, 'ACCESS_CHANGED')
        throw error
      }
      return { moved: true, ...(await this.view()) }
    },

    /** Whether one session subject may see the status rows of every cluster; read for every ClusterList request. */
    async seeAllClustersFor(subject) {
      if (!subject || !['Local', 'OIDC'].includes(subject.method) || typeof subject.providerId !== 'string' || typeof subject.subjectId !== 'string') return false
      if (subject.method === 'OIDC' && subject.providerId !== providerId) return false
      if (subject.method === 'Local' && subject.providerId !== LOCAL_PROVIDER) return false
      const row = await store.optionsFor({ providerId: subject.providerId, subjectId: subject.subjectId })
      return row?.see_all_clusters === true && !(await store.fence()).paused
    },

    async revoke(actor, id, correlationId) {
      if (typeof id !== 'string' || !UUID.test(id)) throw invalid('ACCESS_GRANT_INVALID')
      const row = await store.revoke(id, { actorId: actor.id, correlationId, authorize: actor.current })
      if (!row) throw new ConsoleAccessError(404, 'ACCESS_GRANT_UNKNOWN')
      return { revoked: row.id, ...(await this.view()) }
    },

    /** Active grants of one session subject; read for every authorization decision. */
    async grantsFor(subject) {
      if (!subject || !['Local', 'OIDC'].includes(subject.method) || typeof subject.providerId !== 'string' || typeof subject.subjectId !== 'string') return []
      if (subject.method === 'OIDC' && subject.providerId !== providerId) return []
      if (subject.method === 'Local' && subject.providerId !== LOCAL_PROVIDER) return []
      const rows = await store.activeFor({ providerId: subject.providerId, subjectId: subject.subjectId })
      // A recovered or moved database grants nothing until a Super Admin has reviewed and resumed Console access.
      if (!rows.length || (await store.fence()).paused) return []
      return effectiveGrants(rows)
    },

    /**
     * Sign-in mapper for the OIDC callback (founder decision 2026-12-30): every verified sign-in records a directory
     * entry. A configuration-mapped subject signs in exactly as before. Any other subject signs in only with at least one
     * active grant; without one it is refused with ACCESS_PENDING (the entry stays, with no access, for an administrator).
     */
    signInMapper({ mapped, environmentId, tenantId, authorizationRevision, log = () => {}, nativeAccessHeld = async () => false,
      nativePermission = 'native.kubeconfig' }) {
      return async (claims) => {
        const authorization = await mapped(claims)
        let entry
        try {
          entry = await store.recordSignIn({ providerId, subjectId: claims.sub, displayName: displayNameFromClaims(claims), email: emailFromClaims(claims) })
        } catch (error) {
          // A mapped subject keeps its v1.2.7 sign-in when the directory cannot be written; an unmapped one is refused.
          log(error)
          if (authorization) return authorization
          throw error
        }
        if (authorization) return authorization
        if (entry?.state !== 'Active') return null
        const grants = await store.activeFor({ providerId, subjectId: claims.sub })
        const subject = { id: `oidc-user-${entry.id}`, providerId, subjectId: claims.sub, displayName: entry.display_name, method: 'OIDC', assurance: ['OIDC'] }
        // A database paused after a recovery admits neither kind of session (its records may predate a revocation).
        if ((await store.fence()).paused) return { denied: 'ACCESS_PENDING' }
        // UAM-3a decision D1: Native Access lets the session list and download the user's own kubeconfigs (Kubernetes
        // RBAC decides what they allow); it releases no Console resource. Console access never authorizes a kubeconfig,
        // so a user holding both needs native.kubeconfig as well (found in lab qualification). Each issuance still
        // requires the user's current assignment on that cluster.
        let held = false
        try { held = await nativeAccessHeld({ providerId, subjectId: claims.sub, identityId: subject.id }) === true } catch (error) { log(error) }
        if (grants.length) {
          return {
            subject,
            scope: { environmentId, tenantIds: [tenantId] },
            // Console access is not stored in the session: every request derives it from the grants of that moment.
            permissions: held ? [nativePermission] : [],
            authorizationRevision,
          }
        }
        if (held) return { subject, scope: { environmentId, tenantIds: [tenantId] }, permissions: [nativePermission], authorizationRevision }
        return { denied: 'ACCESS_PENDING' }
      }
    },
  }
}
