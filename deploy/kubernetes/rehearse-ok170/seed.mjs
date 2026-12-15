import { readFileSync, writeFileSync, mkdirSync, lstatSync, mkdtempSync, chmodSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes, scryptSync } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deploymentImage, parse } from '../recovery-image.mjs'
import { stop, readJson } from './config.mjs'
import { kubectl, checkTarget, assertSetupAbsent, createMarker, recordCreatedObject } from './target.mjs'
import { patchDeployment } from './packages.mjs'
import { defaultRun } from './q9.mjs'
import { prettyJson, sha256, sleepSync } from './common.mjs'

const namespace = 'openkubes-console'
const key = (o) => `${o.kind}/${o.metadata.name}`
const scope = (o) => o.metadata.namespace ? ['-n', o.metadata.namespace] : []
const resource = (o) => `${o.kind}${o.apiVersion.includes('/') ? '.' + o.apiVersion.split('/')[0] : ''}/${o.metadata.name}`
export const secretClasses = {
  generated: ['ok-console-session', 'ok-console-local-access'],
  supplied: ['ok-console-oidc', 'ok-console-oidc-ca'],
  'controller-issued': ['ok-console-db-app', 'ok-console-db-ca', 'observed-state-producer-server-tls', 'ok-console-observed-state-client-tls', 'ok-console-ingress-tls'],
}
export const referenceNames = ['Service/observed-state-producer', 'Deployment/ok-console', 'Deployment/observed-state-producer', 'ConfigMap/observed-state-producer-cluster-observations', 'Ingress/ok-console']
export const budgets = { certificate: 180, cnpg: 300, rollout: 180, probe: 120, deletion: 60, secret: 180, ingress: 180, ownership: 60 }

// Inspect the Kubernetes reference forms, including init containers and projected sources.
export function discoverSecrets(objects) {
  const names = new Set()
  const visit = (value) => {
    if (!value || typeof value !== 'object') return
    if (value.secret?.secretName) names.add(value.secret.secretName)
    if (value.secret?.name) names.add(value.secret.name)
    if (value.secretKeyRef?.name) names.add(value.secretKeyRef.name)
    if (value.secretRef?.name) names.add(value.secretRef.name)
    for (const entry of value.imagePullSecrets ?? []) names.add(entry.name)
    for (const child of Object.values(value)) visit(child)
  }
  for (const o of objects) {
    visit(o)
    if (o.kind === 'Ingress') for (const tls of o.spec?.tls ?? []) names.add(tls.secretName)
    if (o.kind === 'Certificate') names.add(o.spec?.secretName)
  }
  for (const name of names) {
    if (!Object.values(secretClasses).flat().includes(name)) stop('seed', 'unknown Secret reference') // guard: seed-secret-reference
  }
  if (objects.some((o) => o.kind === 'Secret')) stop('seed', 'render contains Secret') // guard: seed-render-secret
  return names
}

export function generatedSecrets(environmentId, tenantId, primaryKeyId) {
  const password = randomBytes(32).toString('base64url'), salt = randomBytes(16)
  const verifier = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const account = { username: 'rehearsal-recovery', identityId: 'rehearsal-recovery', displayName: 'Rehearsal Recovery', enabled: true, environmentId, tenantIds: [tenantId], permissions: ['platform.read'], salt: salt.toString('base64'), verifier: verifier.toString('base64') }
  return { password, secrets: {
    'ok-console-session': { 'keys.json': JSON.stringify({ [primaryKeyId]: randomBytes(32).toString('base64') }) },
    'ok-console-local-access': { 'accounts.json': JSON.stringify({ version: 'v1', accounts: [account] }), pepper: randomBytes(32).toString('base64') },
  } }
}

// A path is an array of FieldsV1 keys, not a dot-joined string: annotation names
// and list keys contain punctuation. Include interior nodes and the "." membership.
export function fieldPaths(tree, prefix = []) {
  return Object.entries(tree ?? {}).flatMap(([name, child]) => [JSON.stringify([...prefix, name]), ...fieldPaths(child, [...prefix, name])]).sort()
}
const entryKey = (e) => JSON.stringify([e.manager, e.operation, e.subresource ?? ''])
export function fidelityDiff(expected, actual) {
  const wanted = new Map((expected ?? []).map((e) => [entryKey(e), fieldPaths(e.fieldsV1)]))
  const found = new Map((actual ?? []).map((e) => [entryKey(e), fieldPaths(e.fieldsV1)]))
  const entries = [...new Set([...wanted.keys(), ...found.keys()])].sort().map((entry) => ({ entry: JSON.parse(entry), missing: (wanted.get(entry) ?? []).filter((p) => !found.get(entry)?.includes(p)), extra: (found.get(entry) ?? []).filter((p) => !wanted.get(entry)?.includes(p)), absent: !found.has(entry), unexpected: !wanted.has(entry) })).filter((e) => e.absent || e.unexpected || e.missing.length || e.extra.length)
  const managers = (es) => [...new Set((es ?? []).map((e) => e.manager))].sort()
  return { managers: { missing: managers(expected).filter((m) => !managers(actual).includes(m)), extra: managers(actual).filter((m) => !managers(expected).includes(m)) }, entries }
}
export function assertFidelity(name, diff) {
  if (diff.entries.length || diff.managers.missing.length || diff.managers.extra.length) stop('seed fidelity', name) // guard: seed-fidelity
}

const equalKeys = (value, selector) => value && Object.entries(selector).every(([k, v]) => isDeepStrictEqual(value[k], v))
function child(value, token) {
  if (token.startsWith('f:')) return value?.[token.slice(2)]
  if (token.startsWith('k:')) return value?.find?.((item) => equalKeys(item, JSON.parse(token.slice(2))))
  if (token.startsWith('v:')) return value?.find?.((item) => isDeepStrictEqual(item, JSON.parse(token.slice(2))))
  if (token.startsWith('i:')) return value?.[Number(token.slice(2))]
  stop('seed', 'unsupported FieldsV1 token')
}
// Project exactly a reference field set, taking absent render values from captured
// non-Secret state. No environment or Secret is consulted for this operation.
export function referencePartial(rendered, captured, tree, statePaths, prefix = []) {
  if (Object.keys(tree).length === 0) {
    if (rendered === undefined && captured === undefined) stop('seed', 'missing reference value') // guard: seed-reference-value
    if (rendered === undefined) statePaths.push(JSON.stringify(prefix))
    return structuredClone(rendered === undefined ? captured : rendered)
  }
  if (rendered === undefined && Object.hasOwn(tree, '.')) statePaths.push(JSON.stringify([...prefix, '.'])) // guard: seed-state-membership
  const list = Object.keys(tree).some((token) => /^[kvi]:/.test(token))
  const result = list ? [] : {}
  // fieldsV1 keys are stored sorted; SSA adopts the APPLIED list order. Keyed/valued items therefore follow the
  // rendered list (then the captured live list for seed-state items), never fieldsV1 key order (live seed run 7
  // produced an alphabetical producer env while live ok-shared has render order).
  const ordered = []
  for (const [token, fields] of Object.entries(tree)) {
    if (token === '.') continue
    const projected = referencePartial(child(rendered, token), child(captured, token), fields, statePaths, [...prefix, token])
    if (token.startsWith('f:')) result[token.slice(2)] = projected
    else if (token.startsWith('k:')) ordered.push({ item: { ...JSON.parse(token.slice(2)), ...projected }, rank: listRank(rendered, captured, token) })
    else if (token.startsWith('v:')) ordered.push({ item: projected, rank: listRank(rendered, captured, token) })
    else if (token.startsWith('i:')) result[Number(token.slice(2))] = projected
  }
  for (const { item } of ordered.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])) result.push(item)
  return result
}
// [source, index]: source 0 = rendered list, 1 = captured live list; an item in neither is a missing-value STOP
// raised by the leaf recursion above, so rank 2 only keeps the sort total.
function listRank(rendered, captured, token) {
  for (const [source, values] of [[0, rendered], [1, captured]]) {
    if (!Array.isArray(values)) continue
    const index = values.indexOf(child(values, token))
    if (index >= 0) return [source, index]
  }
  return [2, 0]
}
function mergeState(target, partial) {
  if (Array.isArray(partial)) {
    if (!Array.isArray(target)) return structuredClone(partial)
    for (const item of partial) {
      const found = item?.name ? target.findIndex((x) => x.name === item.name) : item?.port ? target.findIndex((x) => x.port === item.port && x.protocol === item.protocol) : -1
      if (found < 0) { if (!target.some((x) => isDeepStrictEqual(x, item))) target.push(structuredClone(item)) }
      else target[found] = mergeState(target[found], item)
    }
    return target
  }
  if (partial && typeof partial === 'object') {
    target = target && typeof target === 'object' ? target : {}
    for (const [k, v] of Object.entries(partial)) target[k] = mergeState(target[k], v)
    return target
  }
  return structuredClone(partial)
}
export function loadReferences(config) {
  const full = readJson(join(config.referenceFieldsDir, 'objects.json'))
  const fields = readJson(join(config.referenceFieldsDir, 'fields-only.json'))
  const objects = (v) => Array.isArray(v) ? v : v.items ?? v.objects ?? [v]
  const refs = [...objects(full), ...objects(fields)].filter((o) => referenceNames.includes(o.kind + '/' + (o.metadata?.name ?? o.name)))
  if (referenceNames.some((name) => refs.filter((o) => (o.kind + '/' + (o.metadata?.name ?? o.name)) === name).length !== 1)) stop('seed', 'reference inventory') // guard: seed-reference-inventory
  return refs.map((o) => ({ ...o, metadata: { ...o.metadata, name: o.metadata?.name ?? o.name, managedFields: o.metadata?.managedFields ?? o.managedFields } }))
}

export function imageIDForm(imageID, release, platform) {
  const normalized = typeof imageID === 'string' ? imageID.replace(/^docker-pullable:\/\//, '') : ''
  const match = /^([^\s@]+)@(sha256:[a-f0-9]{64})$/.exec(normalized)
  const approved = release.platforms?.[platform]
  const repository = release.image.split('@')[0]
  const form = !match ? (/^sha256:[a-f0-9]{64}$/.test(normalized) ? 'bare-digest' : 'unrecognized') : match[2] === release.image.split('@')[1] ? 'index' : 'platform-child'
  return { form, approved: Boolean(match && match[1] === repository && form === 'platform-child' && match[2] === approved) }
}
export function assertImageID(observed) {
  if (!observed.approved) stop('seed', 'imageID-form') // guard: seed-image-id
}
export function assertMarkerFirst(records, nonce) {
  if (records[0]?.kind !== 'ConfigMap' || records[0]?.name !== 'ok170-rehearsal-marker' || records[0]?.namespace !== 'kube-system' || !records[0]?.uid || !nonce?.trim()) stop('seed', 'marker must be records[0]') // guard: seed-marker-first
}

// Same projection contract as ok170-gates: compare ordered lists and all user fields.
const pointer = (s) => s.replaceAll('~', '~0').replaceAll('/', '~1')
export function seedProjection(object) {
  const result = { metadata: {} }
  for (const name of ['spec', 'data', 'binaryData', 'immutable']) if (Object.hasOwn(object, name)) result[name] = object[name]
  for (const name of ['labels', 'annotations', 'finalizers', 'ownerReferences']) if (Object.hasOwn(object.metadata, name)) result.metadata[name] = object.metadata[name]
  return result
}
// The Deployment revision is a controller counter, not a rendered or seeded value (both sides drop it).
// Final values cover every user field: ServiceAccount automountServiceAccountToken, RBAC rules/subjects/roleRef and
// other top-level fields sit outside spec/data (seedProjection is the narrower gate contract for admitted kinds).
export function valueProjection(object) {
  const result = { metadata: {} }
  for (const name of Object.keys(object)) if (!['apiVersion', 'kind', 'metadata', 'status'].includes(name)) result[name] = object[name]
  for (const name of ['labels', 'annotations', 'finalizers', 'ownerReferences']) if (Object.hasOwn(object.metadata ?? {}, name)) result.metadata[name] = object.metadata[name]
  return result
}
export function finalProjection(o) {
  const projected = structuredClone(valueProjection(o))
  const value = { kind: o.kind, ...projected, metadata: { name: o.metadata.name, ...projected.metadata } }
  if (o.kind === 'Deployment' && value.metadata.annotations) {
    delete value.metadata.annotations['deployment.kubernetes.io/revision']
    if (!Object.keys(value.metadata.annotations).length) delete value.metadata.annotations
  }
  return value
}
// Does a non-status managedFields entry own the object node at path (or anything under it)?
export function ownedBy(object, entries, path) {
  return (entries ?? []).filter((e) => e.subresource !== 'status').filter((entry) => {
    let value = object, tree = entry.fieldsV1 ?? {}
    for (const segment of path) {
      if (!Object.keys(tree).length) return true // an atomic leaf owns everything below it
      let token
      if (Array.isArray(value)) {
        const item = value[Number(segment)]
        token = Object.keys(tree).find((t) => t.startsWith('i:') ? Number(t.slice(2)) === Number(segment) : /^[kv]:/.test(t) && child(value, t) === item)
        value = item
      } else {
        token = 'f:' + segment
        value = value?.[segment]
      }
      if (token === undefined || !Object.hasOwn(tree, token)) return false
      tree = tree[token]
    }
    return true
  }).map((e) => e.manager)
}
// Render and seed-state paths must hold exactly the expected value; a path only the server added (a default,
// an allocated clusterIP) must be owned by no manager, so a server value can never stand in for an owned one.
export function assertFinalValues(expected, actual, live = actual) {
  const visit = (a, b, path) => {
    if (isDeepStrictEqual(a, b)) return
    if (a === undefined) {
      const owners = ownedBy(live, live.metadata?.managedFields, path)
      if (owners.length) stop('seed final values', key(expected) + ' server-only path owned /' + path.map(pointer).join('/') + ' by ' + owners.join(',')) // guard: seed-final-server-owned
      return
    }
    if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) && (!Array.isArray(a) || a.length === b.length)) {
      for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) visit(a[name], b[name], [...path, name])
      return
    }
    stop('seed final values', key(expected) + ' /' + path.map(pointer).join('/')) // guard: seed-final-values
  }
  visit(valueProjection(expected), valueProjection(actual), [])
}

// Shared with the scratch expectations oracle; the seed call order is unchanged.
export function ownershipPlans(refs, rendered, breakglass, onState = () => {}) {
  return refs.map((ref) => {
      const base = rendered.find((o) => key(o) === key(ref))
      if (!base || ref.kind === 'Secret' || !Array.isArray(ref.metadata.managedFields)) stop('seed', 'reference object or managedFields') // guard: seed-reference-object
      const final = structuredClone(base)
      const entries = ref.metadata.managedFields.filter((e) => !e.subresource).map((entry) => {
        const source = ref.kind === 'Service' && entry.manager === 'ok-173-breakglass' ? breakglass.find((o) => key(o) === key(ref)) : base
        const paths = []
        const partial = referencePartial(source, ref, entry.fieldsV1, paths)
        mergeState(final, partial)
        paths.forEach((path) => onState(`seed-state ${key(ref)} ${path}`))
        return { entry, partial: { ...partial, apiVersion: base.apiVersion, kind: base.kind, metadata: { ...partial.metadata, name: base.metadata.name, namespace: base.metadata.namespace } } }
      })
      return { ref, base, final, entries }
    })
}

export function ownershipRound(plans, { command, get, apply, record = { temporary: [] }, save = () => {}, setStep = () => {} }) {
    // kubectl opens --patch-file; /dev/stdin is a socket under spawnSync input (ENXIO), so use a private file.
    const patch = (base, manager, ops) => {
      const dir = mkdtempSync(join(tmpdir(), 'ok170-patch-'))
      try {
        chmodSync(dir, 0o700)
        const file = join(dir, 'patch.json')
        writeFileSync(file, JSON.stringify(ops), { mode: 0o600, flag: 'wx' })
        return command(['patch', resource(base), ...scope(base), '--type=json', `--field-manager=${manager}`, `--patch-file=${file}`])
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }
    const updates = (tree, tokens = []) => Object.entries(tree).flatMap(([token, fields]) => {
      if (token === '.') return []
      const path = [...tokens, token]
      return Object.hasOwn(fields, '.') || Object.keys(fields).length === 0 ? [{ tokens: path, remove: Object.hasOwn(fields, '.') }] : updates(fields, path)
    })
    const locate = (object, tokens) => {
      let value = object
      const segments = [], tests = []
      for (const token of tokens) {
        let segment
        if (token.startsWith('f:')) segment = token.slice(2)
        else {
          const selector = token.startsWith('k:') ? JSON.parse(token.slice(2)) : null
          const matches = Array.isArray(value) ? value.map((v, i) => (selector ? equalKeys(v, selector) : token.startsWith('v:') ? isDeepStrictEqual(v, JSON.parse(token.slice(2))) : i === Number(token.slice(2))) ? i : -1).filter((i) => i >= 0) : []
          if (matches.length !== 1) stop('seed', 'Update list key') // guard: seed-update-key
          segment = String(matches[0])
          const path = '/' + [...segments, segment].map(pointer).join('/')
          tests.push(...(selector ? Object.entries(selector).map(([k, v]) => ({ op: 'test', path: path + '/' + pointer(k), value: v })) : [{ op: 'test', path, value: value[segment] }]))
        }
        segments.push(segment)
        value = value?.[segment]
      }
      const path = '/' + segments.map(pointer).join('/')
      // Also guard maps/leaves and detect concurrent changes before removal.
      tests.push({ op: 'test', path, value })
      return { path, tests, finalValue: value }
    }
      for (const plan of plans) {
        for (const { entry } of plan.entries.filter(({ entry }) => entry.operation === 'Update')) {
          for (const { tokens, remove } of updates(entry.fieldsV1)) {
            setStep('ownership patch ' + entry.manager + ' ' + tokens.map((t) => t.startsWith('k:') ? Object.values(JSON.parse(t.slice(2))).join(' ') : t.startsWith('f:') ? t.slice(2) : 'list entry').join(' '))
            const live = get(plan.base)
            const { path, tests, finalValue } = locate(live, tokens)
            const temporary = remove ? null : typeof finalValue === 'number' ? finalValue + 1 : typeof finalValue === 'boolean' ? !finalValue : typeof finalValue === 'string' ? finalValue + '-ok170-temporary' : {}
            record.temporary.push({ object: key(plan.base), manager: entry.manager, path, operation: remove ? 'remove/restore' : 'toggle/restore', sha256: sha256(JSON.stringify(temporary)) }); save()
            patch(plan.base, entry.manager, [...tests, { op: remove ? 'remove' : 'replace', path, ...(remove ? {} : { value: temporary }) }])
            const parentPath = path.slice(0, path.lastIndexOf('/'))
            const parent = path.slice(1, path.lastIndexOf('/')).split('/').reduce((v, p) => v[p.replaceAll('~1', '/').replaceAll('~0', '~')], live)
            const remaining = structuredClone(parent)
            const last = path.slice(path.lastIndexOf('/') + 1).replaceAll('~1', '/').replaceAll('~0', '~')
            if (remove) { if (Array.isArray(remaining)) remaining.splice(Number(last), 1); else delete remaining[last] }
            else remaining[last] = temporary
            patch(plan.base, entry.manager, [...tests.filter((t) => !t.path.startsWith(path)), { op: 'test', path: parentPath, value: remaining }, { op: remove ? 'add' : 'replace', path, value: finalValue }])
          }
        }
        for (const { entry, partial } of plan.entries.filter(({ entry }) => entry.operation === 'Apply')) apply(partial, entry.manager)
      }
}

/** The seed and scratch oracle execute this one ordered object rebuild. */
export function seedObjectSequence(rendered, refs, breakglass, {
  command, get, apply, now, sleep, record = { temporary: [], ownershipRounds: 0 }, save = () => {},
  setStep = () => {}, onState = () => {}, afterInitialApply = () => {}, afterOwnership = () => {}, afterFinalValues = () => {},
  prepareBase = (o) => o, project = finalProjection, fidelityEntries = (entries) => entries,
  onFidelity = () => {}, timed = (_name, _budget, fn) => fn(),
}) {
  for (const o of rendered) apply(o, 'ok-172-live', true)
  afterInitialApply()
  setStep('ownership plan')
  const plans = ownershipPlans(refs, rendered.map(prepareBase), breakglass, onState)
  // Introduce captured state only after the plain rendered objects exist.
  for (const plan of plans) apply(plan.final)
  const readFidelity = () => {
    const fidelity = {}
    for (const { ref, base } of plans) fidelity[key(base)] = fidelityDiff(fidelityEntries(ref.metadata.managedFields), fidelityEntries(get(base).metadata.managedFields))
    onFidelity(fidelity)
    return fidelity
  }
  let fidelity
  for (let round = 0; round < 3; round++) {
    timed('ownership settle', budgets.ownership, () => {
      const deadline = now() + budgets.ownership * 1000
      record.ownershipRounds++
      ownershipRound(plans, { command, get, apply, record, save, setStep })
      do {
        setStep('ownership fidelity')
        fidelity = readFidelity()
        if (Object.values(fidelity).every((d) => !d.entries.length && !d.managers.missing.length && !d.managers.extra.length)) break
        if (now() >= deadline) break
        sleep(1000)
      } while (true)
    })
    if (Object.values(fidelity).every((d) => !d.entries.length && !d.managers.missing.length && !d.managers.extra.length)) break
  }
  for (const [name, diff] of Object.entries(fidelity)) assertFidelity(name, diff)
  afterOwnership()
  // Re-read after the caller's rollout/status waits, including controller entries.
  setStep('settled fidelity')
  for (const [name, diff] of Object.entries(readFidelity())) assertFidelity(name, diff)
  setStep('final values')
  for (const base of rendered) {
    const live = get(base)
    assertFinalValues(project(plans.find((p) => key(p.base) === key(base))?.final ?? base), project(live), live)
  }
  // Runtime checks (imageID, Ingress) come after: a designed runtime STOP must not hide a value defect.
  afterFinalValues()
  return plans
}

export function ingressAdmitted(config, inherited = process.env, port = 443, observation = {}) {
  const host = 'console.ok-shared.internal'
  const authority = port === 443 ? host : host + ':' + port
  const curlHome = mkdtempSync(join(tmpdir(), 'ok170-seed-curl-'))
  try {
    writeFileSync(join(curlHome, '.curlrc'), '', { flag: 'wx', mode: 0o600 })
    const caPath = join(curlHome, 'ca')
    mkdirSync(caPath, { mode: 0o700 })
    const result = defaultRun('curl', [
      '-q', '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}\n',
      '--max-time', '10', '--noproxy', '*', '--resolve', host + ':' + port + ':' + config.ingressAddress,
      '--cacert', config.ingressCaFile, '--capath', caPath, 'https://' + authority + '/health/live',
    ], { PATH: inherited.PATH, CURL_HOME: curlHome, XDG_CONFIG_HOME: curlHome, HOME: curlHome })
    const output = result.stdout?.toString()
    observation.curlExitCode = result.status
    observation.http_code = /^([0-9]{3})\n$/.exec(output)?.[1] ?? null
    if (result.error) stop('seed', 'Ingress probe curl ' + (result.error.code ?? 'unknown'))
    if (result.status === 77) stop('seed', 'Ingress probe curl 77')
    return result.status === 0 && output === '204\n'
  } finally { rmSync(curlHome, { recursive: true, force: true }) }
}

export function keycloakProbeScript(host, port = 443) {
  return `const deadline = setTimeout(() => process.exit(2), 10000)
const https = require('node:https')
let ca = ''
process.stdin.on('data', (chunk) => { ca += chunk })
process.stdin.on('end', () => {
  process.exitCode = 2
  const fail = () => {
    clearTimeout(deadline)
    request.destroy()
  }
  const request = https.get({
    host: ${JSON.stringify(host)}, port: ${JSON.stringify(port)},
    servername: 'keycloak.ok-shared.internal', headers: { Host: 'keycloak.ok-shared.internal' },
    path: '/realms/openkubes/.well-known/openid-configuration', ca, rejectUnauthorized: true,
  }, (response) => {
    let body = ''
    response.setEncoding('utf8')
    response.on('data', (chunk) => { body += chunk })
    response.on('aborted', fail)
    response.on('error', fail)
    response.on('close', fail)
    response.on('end', () => {
      clearTimeout(deadline)
      try {
        if (response.statusCode === 200 && JSON.parse(body).issuer === 'https://keycloak.ok-shared.internal/realms/openkubes') process.exit(0)
      } catch { /* Keep the failure exit code for malformed discovery documents. */ }
    })
  })
  request.on('error', fail)
})`
}

// Timing is recorded independently of the checked command's identity reads.
export function seedTimedCommands(config, run, options, inherited, now, observation) {
  const command = (args, input) => run(config, args, input, inherited, options())
  const timed = (name, budget, fn, details) => {
    const start = now()
    observation.start(name)
    try { return fn() } finally {
      const durationMs = now() - start
      observation.finish({ name, budgetSeconds: budget, durationMs, withinBudget: durationMs <= budget * 1000, ...details })
    }
  }
  return { command, timed }
}

export function seed(config, output, { nonce = process.env.OK170_RUN_NONCE, run = kubectl, probeIngress = ingressAdmitted, inherited = process.env, now = () => Date.now(), sleep = sleepSync } = {}) {
  if (config.pullSecretFile) stop('seed', 'pull secret unsupported') // guard: seed-pull-secret
  if (typeof nonce !== 'string' || !nonce.trim()) stop('seed', 'marker nonce required') // guard: seed-nonce
  output = resolve(output)
  if (lstatSync(output, { throwIfNoEntry: false })) stop('seed', 'output exists') // guard: seed-output
  mkdirSync(output, { mode: 0o700 })
  const recordPath = join(output, 'created-objects.json')
  const record = { method: 'Update remove/restore membership or toggle/restore leaf; then complete non-forced SSA per Apply entry; status by controller', temporary: [], waits: [], imageIDs: [], ownershipRounds: 0 }
  const inventory = Object.entries(secretClasses).flatMap(([type, names]) => names.map((name) => `Secret ${type} ${name}`))
  const save = () => {
    writeFileSync(join(output, 'seed-inventory.txt'), inventory.join('\n') + '\n', { mode: 0o600 })
    writeFileSync(join(output, 'seed-record.json'), prettyJson(record), { mode: 0o600 })
  }
  let setup = true, step = 'target check'
  const { command, timed } = seedTimedCommands(config, run, () => ({ nonce, setup, sleep }), inherited, now, {
    start(name) { step = name },
    finish(wait) { record.waits.push(wait); save() },
  })
  const get = (o) => JSON.parse(command(['get', resource(o), ...scope(o), '--show-managed-fields', '-o', 'json']))
  const wait = (name, budget, args) => timed(name, budget, () => command([...args, `--timeout=${budget}s`]))
  const poll = (name, budget, fn, observation) => timed(name, budget, () => {
    const end = now() + budget * 1000
    do { if (fn()) return; sleep(1000) } while (now() < end)
    stop('seed', name)
  }, observation)
  const apply = (object, manager = 'ok-172-live', track = false) => {
    step = 'apply ' + manager + ' ' + key(object)
    // Never request the returned Secret body. UIDs are obtained separately.
    command(['apply', '--server-side', `--field-manager=${manager}`, '-f', '-'], JSON.stringify(object))
    if (track) {
      const raw = object.kind === 'Secret' ? command(['get', resource(object), ...scope(object), '-o', 'jsonpath={.metadata.uid}']) : get(object).metadata.uid
      recordCreatedObject(recordPath, { ...object, metadata: { ...object.metadata, uid: raw.trim() } })
    }
  }
  try {
    checkTarget(config, { setup: true, run, inherited, sleep })
    // Kustomize is local, but uses the same checked runner as every other kubectl invocation.
    const render = (overlay) => { step = 'render ' + overlay; return parse('yaml', command(['kustomize', join(config.reviewedCheckout, 'deploy/kubernetes/overlays', overlay)]), 'STOP seed render') }
    const rendered = render('ok-shared-live'), breakglass = render('ok-shared-breakglass')
    const release = readJson(config.releaseJson), refs = loadReferences(config)
    discoverSecrets(rendered)
    for (const o of rendered) {
      patchDeployment(o, config.oidc.clientId)
      if (o.kind === 'Deployment') for (const container of o.spec.template.spec.containers) {
        if (o.metadata.name === 'ok-console' && container.name === 'console') container.image = deploymentImage(release.C0)
        if (o.metadata.name === 'observed-state-producer' && container.name === 'producer') container.image = deploymentImage(release.P0)
      }
    }
    const ns = rendered.find((o) => o.kind === 'Namespace' && o.metadata.name === namespace)
    if (!ns) stop('seed', 'Namespace openkubes-console render') // guard: seed-namespace
    step = 'setup absence'
    assertSetupAbsent(config, rendered, run, { inherited, sleep })
    step = 'marker creation'
    createMarker(config, nonce, recordPath, run, { inherited, sleep })
    setup = false
    assertMarkerFirst(readJson(recordPath), nonce)
    apply(ns, 'ok-172-live', true)
    const requireObject = (kind, name, condition = () => true) => {
      step = 'prerequisite ' + kind + '/' + name
      let object
      try { object = JSON.parse(command(['get', `${kind}/${name}`, '-o', 'json'])) } catch { stop('seed prerequisite', `${kind}/${name}`) }
      if (!object?.metadata?.name || !condition(object)) stop('seed prerequisite', `${kind}/${name}`) // guard: seed-prerequisite
    }
    for (const crd of ['clusters.postgresql.cnpg.io', 'certificates.cert-manager.io', 'ciliumnetworkpolicies.cilium.io']) requireObject('CustomResourceDefinition', crd)
    requireObject('ClusterIssuer', 'ok-shared-internal-ca', (o) => o.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))
    for (const o of rendered) {
      if (o.kind === 'Cluster') requireObject('StorageClass', o.spec.storage.storageClass)
      if (o.kind === 'Ingress') requireObject('IngressClass', o.spec.ingressClassName)
    }
    const consoleSpec = rendered.find((o) => key(o) === 'Deployment/ok-console').spec.template.spec
    const consoleEnv = Object.fromEntries(consoleSpec.containers.find((c) => c.name === 'console').env.filter((e) => e.value !== undefined).map((e) => [e.name, e.value]))
    const probe = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'ok170-keycloak-probe', namespace }, spec: {
      restartPolicy: 'Never', activeDeadlineSeconds: budgets.probe, securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{ name: 'probe', image: deploymentImage(release.C0), securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } }, resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '100m', memory: '128Mi' } }, command: ['/nodejs/bin/node', '-e', 'setTimeout(()=>{},120000)'] }],
    } }
    apply(probe, 'ok-172-live', true)
    try {
      wait('probe ready', budgets.probe, ['wait', '-n', namespace, 'pod/' + probe.metadata.name, '--for=condition=Ready'])
      // CA enters the Pod over stdin; no Secret, local credential file or argv value.
      const script = keycloakProbeScript('192.168.100.207')
      try { timed('Keycloak TCP TLS issuer', budgets.probe, () => command(['exec', '-i', '-n', namespace, probe.metadata.name, '--', '/nodejs/bin/node', '-e', script], readFileSync(config.oidc.caFile))) } catch { stop('seed prerequisite', 'keycloak.ok-shared.internal 192.168.100.207:443 TLS oidc.caFile') }
    } finally {
      wait('probe deletion', budgets.deletion, ['delete', '-n', namespace, 'pod/' + probe.metadata.name, '--wait=true'])
    }
    const generated = generatedSecrets(consoleEnv.OK_CONSOLE_ENVIRONMENT_ID, consoleEnv.OK_CONSOLE_TENANT_ID, consoleEnv.OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID)
    const supplied = { 'ok-console-oidc': { 'client-secret': readFileSync(config.oidc.clientSecretFile, 'utf8').trim(), 'subjects.json': readFileSync(config.oidc.subjectMappingsFile, 'utf8') }, 'ok-console-oidc-ca': { 'ca.crt': readFileSync(config.oidc.caFile, 'utf8') } }
    for (const [name, stringData] of Object.entries({ ...generated.secrets, ...supplied })) apply({ apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type: 'Opaque', stringData }, 'ok-172-live', true)
    seedObjectSequence(rendered.filter((o) => o !== ns), refs, breakglass, {
      command, get, apply, now, sleep, record, save, timed,
      setStep: (value) => { step = value }, onState: (line) => inventory.push(line),
      onFidelity: (fidelity) => writeFileSync(join(output, 'fidelity.json'), prettyJson(fidelity), { mode: 0o600 }),
      afterInitialApply: () => {
        for (const o of rendered.filter((o) => o.kind === 'Certificate')) wait('certificate/' + o.metadata.name, budgets.certificate, ['wait', ...scope(o), resource(o), '--for=condition=Ready'])
        const cluster = rendered.find((o) => o.kind === 'Cluster')
        wait('CNPG Ready', budgets.cnpg, ['wait', ...scope(cluster), resource(cluster), '--for=condition=Ready'])
        for (const name of secretClasses['controller-issued']) poll('controller Secret/' + name, budgets.secret, () => {
          const uid = command(['get', 'Secret/' + name, '-n', namespace, '--ignore-not-found', '-o', 'jsonpath={.metadata.uid}']).trim()
          if (!uid) return false
          recordCreatedObject(recordPath, { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace, uid } }); return true
        })
      },
      afterOwnership: () => {
        for (const [name, replicas] of [['ok-console', 2], ['observed-state-producer', 1]]) {
          wait('rollout/' + name, budgets.rollout, ['rollout', 'status', 'deployment/' + name, '-n', namespace])
          const d = get({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace } })
          if (d.status?.readyReplicas !== replicas || d.status?.updatedReplicas !== replicas || d.status?.replicas !== replicas) stop('seed', 'replicas ' + name) // guard: seed-replicas
        }
      },
      afterFinalValues: () => {
        step = 'final values Namespace/' + namespace
        const liveNamespace = get(ns)
        assertFinalValues(finalProjection(ns), finalProjection(liveNamespace), liveNamespace)
        step = 'runtime inventory'
        const nodes = JSON.parse(command(['get', 'nodes', '-o', 'json'])).items
        const pods = JSON.parse(command(['get', 'pods', '-n', namespace, '-o', 'json'])).items
        for (const [name, role, containerName, count] of [['ok-console', 'C0', 'console', 2], ['observed-state-producer', 'P0', 'producer', 1]]) {
          const selected = pods.filter((p) => p.metadata?.labels?.['app.kubernetes.io/name'] === name && !p.metadata.deletionTimestamp)
          if (selected.length !== count) stop('seed', 'Pod count ' + name) // guard: seed-pods
          for (const pod of selected) for (const container of pod.spec.containers) {
            const status = pod.status?.containerStatuses?.find((s) => s.name === container.name)
            const node = nodes.find((n) => n.metadata.name === pod.spec.nodeName)
            const platform = `${node?.metadata.labels?.['kubernetes.io/os']}/${node?.metadata.labels?.['kubernetes.io/arch']}`
            const result = imageIDForm(status?.imageID, release[role], platform)
            record.imageIDs.push({ pod: pod.metadata.name, container: container.name, role, platform, ...result }); save()
            assertImageID({ ...result, approved: result.approved && container.name === containerName && status?.ready === true })
          }
        }
        // Admission is checked from the driver network, outside Console Pod egress policy.
        const observation = {}
        poll('Ingress admitted', budgets.ingress, () => probeIngress(config, inherited, 443, observation), observation)
      },
    })
    return record
  } catch (error) {
    record.failedStep ??= step
    throw error
  } finally { save() }
}
