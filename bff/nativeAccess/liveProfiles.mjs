import { ISSUER, SUPER_ADMIN_SERVICE_ACCOUNT, WRITER } from '../accessAssignments/accessSetup.mjs'
import { managedSeedFile, parseProfileDocument } from '../kubeconfig/profiles.mjs'

const fingerprint = value => JSON.stringify(value, (_, item) => item instanceof Map || item instanceof Set ? [...item] : item instanceof URL ? item.href : item)

// UAM-3a (ADR-052 §16.3, D8): the live Native Access profile set. The profile file (read once at start, as before) and
// the Console-managed profiles (037, approved by a Super Admin) are validated by the same parser, so one credential
// source per cluster holds across both: a managed entry that collides with a file profile, or is otherwise invalid,
// is left out and logged; it never breaks the file profiles. A DisablePending profile stays in the set (its issuer and
// writer confirm removals) but is marked `disabling`: nothing new is issued or assigned on it.

/** The file-format entry of a Console-managed profile row, and its key in the profile map. */
export function managedEntry(row) {
  const nativeIssuer = {
    enabled: true,
    serviceAccount: { name: ISSUER, uid: row.issuer_sa_uid },
    seedFile: managedSeedFile(row.cluster_id, 'issuer'),
    accounts: [],
    audience: row.audience,
    writer: { serviceAccount: { name: WRITER, uid: row.writer_sa_uid }, seedFile: managedSeedFile(row.cluster_id, 'writer') },
    ...(row.super_admin_sa_uid ? { superAdmin: { serviceAccount: { name: SUPER_ADMIN_SERVICE_ACCOUNT, uid: row.super_admin_sa_uid } } } : {}),
  }
  if (row.binding === 'Local') {
    return { key: `local:${row.cluster_name}`, entry: { local: true, clusterUid: row.cluster_uid, apiServer: row.api_server, apiCa: row.api_ca,
      nativeIssuer: { ...nativeIssuer, clusterName: row.cluster_name } } }
  }
  const routeId = row.binding === 'Outbound' ? row.cluster_name : row.route_id
  return { key: routeId, entry: { routeId, clusterUid: row.cluster_uid, apiServer: row.api_server, apiCa: row.api_ca,
    nativeIssuer: { ...nativeIssuer, enrollmentId: row.enrollment_id } } }
}

export function createLiveProfiles({ fileDocument = [], routes, options = {}, loadManaged = async () => [], onChange = async () => {},
  log = () => {} }) {
  const fileProfiles = parseProfileDocument(fileDocument, routes, options)
  let current = fileProfiles
  let accepted = []
  let queue = Promise.resolve()

  // The profile map for the file entries plus the given managed entries; throws when they do not validate together.
  const build = entries => parseProfileDocument([...fileDocument, ...entries.map(item => item.entry)], routes,
    { ...options, managed: new Set(entries.map(item => item.key)) })

  return {
    fileProfiles,
    get: () => current,
    /**
     * Validates one more managed profile against the current set without changing it: the parsed profile, or
     * undefined when it does not validate (another credential source for the cluster, a mismatched pin, …).
     */
    candidate(row) {
      const item = managedEntry(row)
      try {
        return build([...accepted.filter(other => other.key !== item.key), item]).get(item.key)
      } catch { return undefined }
    },
    /**
     * Reloads the managed profiles and applies the new set (registries are re-synced by `onChange`). Refreshes run one
     * at a time, in call order, so a later refresh always reads the database after an earlier one has applied
     * (independent qualification m3).
     */
    refresh() {
      const run = queue.then(apply, apply)
      queue = run.catch(() => {})
      return run
    },
  }

  async function apply() {
    const rows = await loadManaged()
    const next = []
    let profiles = fileProfiles
    const disabling = new Set()
    for (const row of rows) {
      const item = managedEntry(row)
      try {
        profiles = build([...next, item])
        next.push(item)
        if (row.state === 'DisablePending') disabling.add(item.key)
      } catch {
        log({ event: 'NATIVE_MANAGED_PROFILE_REFUSED', clusterId: row.cluster_id })
      }
    }
    accepted = next
    // An unchanged profile keeps its object: issuers, writers and issuance compare profiles by identity, and a
    // running issuer keeps the profile it started with (found in lab qualification).
    const previous = current
    current = new Map([...profiles].map(([key, profile]) => {
      const value = disabling.has(key)
        ? Object.freeze({ ...profile, nativeIssuer: Object.freeze({ ...profile.nativeIssuer, disabling: true }) }) : profile
      const before = previous.get(key)
      return [key, before && fingerprint(before) === fingerprint(value) ? before : value]
    }))
    await onChange(current)
    return current
  }
}
