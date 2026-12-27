// App Catalog M2 §8.4 preview and §8.5/§12 classification of what was observed after Helm or at a re-check.
import { identityKey } from './manifest.mjs'
import { helmFieldManager, ownedByRelease } from './kube.mjs'

const MAX_CHANGES = 200
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// Leaf paths of an object (arrays by index): { 'spec.replicas': 1, 'data.port': '9898', … }.
export function flatten(value, prefix = '', out = new Map()) {
  if (isObject(value) && Object.keys(value).length) {
    for (const key of Object.keys(value).sort()) flatten(value[key], prefix ? `${prefix}.${key}` : key, out)
  } else if (Array.isArray(value) && value.length) {
    value.forEach((item, index) => flatten(item, `${prefix}[${index}]`, out))
  } else out.set(prefix, value)
  return out
}

// Field-level diff of rendered content: [{ path, before, after }], bounded.
export function fieldDiff(before, after) {
  const a = flatten(before ?? {})
  const b = flatten(after ?? {})
  const changes = []
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const left = a.has(path) ? a.get(path) : undefined
    const right = b.has(path) ? b.get(path) : undefined
    if (JSON.stringify(left) !== JSON.stringify(right)) changes.push({ path, ...(a.has(path) ? { before: left } : {}), ...(b.has(path) ? { after: right } : {}) })
    if (changes.length >= MAX_CHANGES) break
  }
  return changes
}

// The safe preview: rendered content only (Secret objects are refused before this point), per object create, change,
// delete or unchanged. `previous` are the parsed objects of the recorded release (none for an install).
export function preview(previous, next) {
  const before = new Map((previous ?? []).map(item => [item.key, item]))
  const after = new Map(next.map(item => [item.key, item]))
  const objects = []
  for (const [key, item] of after) {
    const old = before.get(key)
    const changes = fieldDiff(old?.object, item.object)
    objects.push({ identity: item.identity, apiVersion: item.object.apiVersion, change: !old ? 'create' : changes.length ? 'change' : 'unchanged', fields: changes })
  }
  for (const [key, item] of before) if (!after.has(key)) objects.push({ identity: item.identity, apiVersion: item.object.apiVersion, change: 'delete', fields: [] })
  return objects.sort((x, y) => identityKey(x.identity).localeCompare(identityKey(y.identity)))
}

/**
 * Classifies an observation against the durable expected pending state (§11). `expected`:
 *   { action, previous: { state, revision, objectSetDigest, objects: [{ key, identity, apiVersion, resource, uid, fieldManager }] },
 *     target: { revision, objectSetDigest, objects: [{ key, identity, apiVersion, resource }] } | null }
 * `observed`: { release: null | { latest: { revision, status }, digest, hooksEmpty }, live: Map<key, object|null> }.
 * Returns { state, match: 'target'|'previous'|'none'|null, revision, objects, remaining, reason }.
 */
export function classify(expected, observed, { release, namespace }) {
  const live = (key) => observed.live.get(key) ?? null
  const owned = (key) => ownedByRelease(live(key), { release, namespace })
  const previous = expected.previous ?? { state: 'Uninstalled', revision: null, objects: [] }
  const previousKeys = new Set(previous.objects.map(item => item.key))
  const rel = observed.release
  const deployed = rel && rel.latest.status === 'deployed' && rel.hooksEmpty

  if (expected.action === 'uninstall') {
    const remaining = previous.objects.filter(item => live(item.key)).map(item => item.identity)
    if (!rel && !remaining.length) return { state: 'Uninstalled', match: 'none', revision: null, objects: [], remaining: [] }
    return { state: 'NeedsAttention', match: null, remaining, reason: rel ? 'RELEASE_PRESENT' : 'OBJECTS_REMAIN' }
  }

  const target = expected.target
  const targetKeys = new Set(target.objects.map(item => item.key))
  // Deployed at the target revision with the confirmed content, retained UIDs unchanged, new objects present and owned.
  if (deployed && rel.latest.revision === target.revision && rel.digest === target.objectSetDigest) {
    const recorded = []
    let problem = null
    for (const item of target.objects) {
      const object = live(item.key)
      const keep = previous.objects.find(old => old.key === item.key)
      const fieldManager = helmFieldManager(object)
      if (!object || !owned(item.key)) { problem = 'OBJECT_MISSING'; break }
      if (keep && object.metadata.uid !== keep.uid) { problem = 'UID_CHANGED'; break }
      if (!fieldManager) { problem = 'FIELD_MANAGER_UNKNOWN'; break }
      recorded.push({ key: item.key, identity: item.identity, apiVersion: item.apiVersion, resource: item.resource, uid: object.metadata.uid, fieldManager })
    }
    if (!problem && [...previousKeys].some(key => !targetKeys.has(key) && live(key))) problem = 'DELETED_OBJECT_PRESENT'
    if (!problem) return { state: 'Deployed', match: 'target', revision: rel.latest.revision, objects: recorded, remaining: [] }
    return { state: 'NeedsAttention', match: null, remaining: [], reason: problem }
  }
  // Deployed with the previous confirmed content (Helm's rollback creates a new revision), recorded UIDs unchanged and
  // nothing new left behind.
  if (previous.revision !== null && deployed && rel.digest === previous.objectSetDigest &&
    previous.objects.every(item => live(item.key)?.metadata?.uid === item.uid && owned(item.key)) &&
    target.objects.every(item => previousKeys.has(item.key) || !live(item.key))) {
    return { state: 'Deployed', match: 'previous', revision: rel.latest.revision, objects: previous.objects, remaining: [] }
  }
  // Nothing installed before and nothing left now (an install that did not happen, or Helm's uninstall on failure).
  if (previous.revision === null && !rel && target.objects.every(item => !live(item.key))) {
    return { state: previous.state === 'Failed' ? 'Failed' : 'Uninstalled', match: 'none', revision: null, objects: [], remaining: [] }
  }
  const remaining = target.objects.filter(item => live(item.key) && !previousKeys.has(item.key)).map(item => item.identity)
  return { state: 'NeedsAttention', match: null, remaining, reason: !rel ? 'RELEASE_ABSENT' : rel.latest.status !== 'deployed' ? `RELEASE_${String(rel.latest.status).toUpperCase().replace(/[^A-Z]/g, '_')}` : 'CONTENT_MISMATCH' }
}
