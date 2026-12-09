import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { checkTarget, targetEnvironment, context, recordCreatedObject } from './target.mjs'
import { loadReferences, seedObjectSequence, seedProjection, budgets, referenceNames } from './seed.mjs'
import { parse } from '../recovery-image.mjs'
import { isRecord, refuseSymlinkAncestors, sha256, stop as scopedStop, sleepSync } from './common.mjs'
import { gateDelta, checkpointPlan, bindingPlan, unscheduledArtifacts, recoveryArtifacts, writeExpectations } from './expectations.mjs'

const stop = (reason) => scopedStop('expectations', reason)
const live = 'ok-172-live', bg = 'ok-173-breakglass', service = 'Service/observed-state-producer'
const liveNamespace = 'openkubes-console'
const scratchIngressClass = 'ok170-scratch-no-controller'
const admissionKinds = new Set(['Deployment', 'Service', 'ConfigMap', 'Ingress'])
const verifierCheckpoints = { g1: 'post-upgrade', 'g3-rollback': 'rollback', 'g3-forward': 'forward' }
const expectedIds = [...referenceNames, 'Service/ok-console', 'ConfigMap/observed-state-producer-ownership', 'ConfigMap/ok-console-postgres-migrations'].sort()
const id = (o) => `${o.kind}/${o.metadata?.name}`
const nonStatus = (entries) => entries.filter((e) => e.subresource !== 'status')
const ownerList = (entries) => {
  const result = entries.map((e) => ({ manager: e.manager, operation: e.operation, ...(e.subresource ? { subresource: e.subresource } : {}), required: true }))
  return result.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)
}
const bounded = (args) => [...args, '--request-timeout=15s']
export function serverKubectl(config, args, input, inherited, options, dispatch = spawnSync) {
  checkTarget(config, { ...options, inherited, scope: 'expectations' })
  return dispatch('kubectl', ['--context', context, ...args], { input, env: targetEnvironment(config, inherited), encoding: args[0] === 'kustomize' ? 'buffer' : 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024 })
}

function fieldPath(path) {
  return typeof path === 'string' && /^\.?[A-Za-z_][\w-]*(?:\[(?:\d+|[\w.-]+="[^"\]\r\n]+")\]|\.[A-Za-z_][\w/-]*)*$/.test(path);
}
// kubectl v1.34.1 appends this fixed help text to SSA conflicts.
const conflictHelp = [
  "Please review the fields above--they currently have other managers. Here",
  "are the ways you can resolve this warning:",
  "* If you intend to manage all of these fields, please re-run the apply",
  "  command with the `--force-conflicts` flag.",
  "* If you do not intend to manage all of the fields, please edit your",
  "  manifest to remove references to the fields that should keep their",
  "  current managers.",
  "* You may co-own fields by updating your manifest to match the existing",
  "  value; in this case, you'll become the manager if the other manager(s)",
  "  stop managing the field (remove it from their configuration).",
  "See https://kubernetes.io/docs/reference/using-api/server-side-apply/#conflicts",
].join('\n');
export function classifyRejection(stderr, artifact) {
  stderr = stderr.replace(/^(?:Warning:[^\r\n]*\r?\n)+/, '');
  const conflict = /^(?:error: |Error from server \(Conflict\): )Apply failed with (\d+) conflicts?: /.exec(stderr);
  if (conflict) {
    let body = stderr.slice(conflict[0].length).replaceAll('\r\n', '\n');
    const help = body.indexOf('\nPlease review the fields above--');
    if (help !== -1) {
      if (body.slice(help + 1).trimEnd() !== conflictHelp) return null;
      body = body.slice(0, help);
    }
    const lines = body.trimEnd().split(/\r?\n/);
    const items = [];
    let manager;
    for (const line of lines) {
      const block = /^(?:- )?conflicts? with "([^"\r\n]+)"(?: using [A-Za-z0-9./-]+)?:([ \t]*(\.[^\r\n]+))?$/.exec(line);
      if (block) {
        manager = block[1];
        if (block[3]) items.push([manager, block[3].trim()]);
      } else if (manager && /^- \./.test(line)) items.push([manager, line.slice(2).trim()]);
      else return null;
    }
    if (items.length !== Number(conflict[1]) || !items.every((m) => fieldPath(m[1]))) return null;
    return { classification: 'conflict', paths: [...new Set(items.map((m) => m[1]))].sort(), managers: items.map((m) => m[0]) };
  }
  const prefix = `The ${artifact.kind} "${artifact.metadata.name}" is invalid:`;
  if (!stderr.startsWith(prefix) && !/^Error from server \(Invalid\):/.test(stderr)) return null;
  const body = stderr.startsWith(prefix) ? stderr.slice(prefix.length) : stderr.replace(/^Error from server \(Invalid\):.*? is invalid:/, '');
  const items = body.trim().split(/\r?\n|,\s+(?=[^,:\r\n]+:\s)/).map((s) => s.trim().replace(/^\*\s+/, ''));
  const paths = items.map((item) => /^([^:]+):\s+.+$/.exec(item)?.[1]);
  if (!paths.length || !paths.every(fieldPath)) return null;
  return { classification: 'invalid', paths: [...new Set(paths)].sort() };
}

/**
 * Procedure L190, G0 undo dry-run as ok-173-breakglass: on the snapshot UID and resourceVersion (both present), zero
 * value delta, and exactly one breakglass v1 Apply entry without subresource on each side with equal, present
 * fieldsV1. Warnings and failures are refused by the caller (success()). Returns the (empty) delta.
 */
export function assertUndoDryRun(snapshot, undone) {
  const uid = snapshot?.metadata?.uid, rv = snapshot?.metadata?.resourceVersion
  if (typeof uid !== 'string' || !uid || typeof rv !== 'string' || !rv || undone?.metadata?.uid !== uid || undone.metadata.resourceVersion !== rv) stop('undo dry-run identity') // guard: server-undo-identity
  const delta = gateDelta(snapshot, undone)
  if (delta.length) stop('undo dry-run value delta') // guard: server-undo-delta
  const entries = (o) => (o.metadata.managedFields ?? []).filter((e) => e.manager === bg && e.operation === 'Apply' && e.apiVersion === 'v1' && !e.subresource)
  const [before, after] = [entries(snapshot), entries(undone)]
  if (before.length !== 1 || after.length !== 1 || !isRecord(before[0].fieldsV1) || !equal(before[0].fieldsV1, after[0].fieldsV1)) stop('undo dry-run breakglass fields') // guard: server-undo-fields
  return delta
}

/** Suppress only an unchanged controller revision; changes remain gate-visible. */
export function admissionDelta(before, after) {
  const a = structuredClone(before), b = structuredClone(after)
  const revision = 'deployment.kubernetes.io/revision'
  if (Object.hasOwn(a.metadata.annotations ?? {}, revision) && Object.hasOwn(b.metadata.annotations ?? {}, revision) && equal(a.metadata.annotations[revision], b.metadata.annotations[revision])) {
    for (const o of [a, b]) if (o.metadata.annotations) {
      delete o.metadata.annotations[revision]
      if (!Object.keys(o.metadata.annotations).length) delete o.metadata.annotations
    }
  }
  return gateDelta(a, b)
}

/** Purely repository-sourced state, evaluated by the disposable API server. */
export function serverExpectations(config, packagesDir, output, { nonce = process.env.OK170_RUN_NONCE, scratchLabel = randomBytes(8).toString('hex'), run = serverKubectl, check, inherited = process.env, now = () => Date.now(), sleep = sleepSync, log = console.error } = {}) {
  if (typeof nonce !== 'string' || !nonce.trim()) stop('nonce') // guard: server-nonce
  if (typeof scratchLabel !== 'string' || !/^[a-z0-9][a-z0-9-]{0,24}$/.test(scratchLabel)) stop('scratch label') // guard: server-scratch-label
  output = resolve(output)
  if (lstatSync(output, { throwIfNoEntry: false }) || lstatSync(output + '.created-objects.json', { throwIfNoEntry: false }) || lstatSync(output + '.scratch-namespace.json', { throwIfNoEntry: false })) stop('output exists') // guard: server-output
  refuseSymlinkAncestors(output, 'expectations') // guard: server-output-link
  // A poll that cannot recheck identity never dispatches its command.
  const loopRetryBudget = (deadline, reason) => ({
    remainingMs: () => deadline - now(),
    onExhausted() {
      const remaining = deadline - now()
      if (remaining > 0) sleep(remaining)
      stop(reason)
    },
  })
  const call = (args, object, retryBudget) => {
    const r = run(config, bounded(args), object === undefined ? undefined : JSON.stringify(object), inherited,
      { nonce, sleep, retryBudget })
    return typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : r
  }
  const success = (r) => {
    if (r.error || r.signal || r.status !== 0 || r.stderr?.length !== 0 || !r.stdout?.toString().trim()) stop('kubectl failed, stderr or empty stdout') // guard: server-success
    return r.stdout
  }
  const command = (args, object, retryBudget) => success(call(args, object, retryBudget))
  const object = (args, input, retryBudget) => JSON.parse(command(args, input, retryBudget))
  if (check) check(config, { nonce, inherited })
  else checkTarget(config, { nonce, inherited, sleep, scope: 'expectations', strict: true, ...(run !== serverKubectl && { run }) })
  const namespace = `ok170-exp-${scratchLabel}`
  const inScratch = (o) => ({ ...o, metadata: { ...o.metadata, namespace } })
  const rewrite = (o) => o.kind === 'Ingress'
    ? inScratch({ ...o, spec: { ...o.spec, ingressClassName: scratchIngressClass } })
    : inScratch(o)
  const get = (o, retryBudget) => object(['get', id(o), '-n', namespace, '--show-managed-fields', '-o', 'json'], undefined, retryBudget)
  const applyArgs = (manager, dry = false) => ['apply', '--server-side', '--force-conflicts=false', `--field-manager=${manager}`, ...(dry ? ['--dry-run=server'] : []), '--show-managed-fields', '-f', '-', '-o', 'json']
  const settleDeployment = (o) => {
    if (o.kind !== 'Deployment') return
    const deadline = now() + budgets.ownership * 1000
    const reason = `Deployment settle ${id(o)}`
    const retryBudget = loopRetryBudget(deadline, reason)
    let previous
    do {
      const current = get(o, retryBudget), revision = current.metadata.annotations?.['deployment.kubernetes.io/revision']
      if (current.status?.observedGeneration === current.metadata.generation && typeof revision === 'string' && revision === previous) return
      previous = current.status?.observedGeneration === current.metadata.generation ? revision : undefined
      sleep(1000)
    } while (now() < deadline)
    stop(reason) // guard: server-deployment-settle
  }
  const apply = (o, manager = live) => {
    // Ownership replay sends partial objects. Preserve their exact field sets.
    const applied = object(applyArgs(manager), inScratch(o))
    settleDeployment(o)
    return applied
  }
  const root = join(packagesDir, 'rehearsal-packages')
  const read = (packageName, name) => JSON.parse(readFileSync(join(root, packageName, name + '.json'), 'utf8'))
  // b1: every artifact a phase applies or admits is hashed from the very bytes the oracle evaluates. The runner
  // recomputes these hashes from the final packages before P0 (binding.mjs verifyPackageBindings).
  const bindings = {}
  let planned
  const bound = (phase, name) => {
    // Code invariant: only planned (phase, artifact) pairs are read; an unplanned one throws on the lookup.
    const packageName = planned[phase][name]
    const bytes = readFileSync(join(root, packageName, name + '.json'))
    const entry = { package: packageName, sha256: sha256(bytes) }
    const phaseBindings = bindings[phase] ??= {}
    if (Object.hasOwn(phaseBindings, name) && !equal(phaseBindings[name], entry)) stop(`binding changed ${phase} ${name}`) // guard: server-binding-stable
    phaseBindings[name] = entry
    return JSON.parse(bytes.toString('utf8'))
  }
  const overlayRender = command(['kustomize', join(packagesDir, 'overlay')])
  const rendered = parse('yaml', overlayRender, 'STOP expectations render')
  const breakglass = parse('yaml', command(['kustomize', join(config.reviewedCheckout, 'deploy/kubernetes/overlays/ok-shared-breakglass')]), 'STOP expectations breakglass render')
  const admitted = rendered.filter((o) => admissionKinds.has(o.kind))
  const ns = rendered.find((o) => o.kind === 'Namespace' && o.metadata.name === liveNamespace)
  if (!ns || admitted.some((o) => (o.metadata?.namespace ?? liveNamespace) !== liveNamespace) || !equal(admitted.map(id).sort(), expectedIds)) stop('render inventory') // guard: server-inventory
  const targets = new Set(admitted.map(id))
  const bases = structuredClone(admitted).map((o) => ({ ...o, metadata: { ...o.metadata, namespace: liveNamespace } }))
  const refs = loadReferences(config)
  const recoveryStatus = read('g0-post-h', 'manifest').recovery.status
  const plan = checkpointPlan(recoveryStatus)
  planned = bindingPlan(recoveryStatus)
  // The verifier admits the UNPINNED overlay render (verify-ok-shared-readonly.sh renders the overlay), so the oracle
  // must too: the render's images must already be the package's initial C0/P0, or every verifier delta is wrong.
  for (const [name, artifact] of [['Deployment/ok-console', 'C0_ROLLBACK'], ['Deployment/observed-state-producer', 'P0_MANIFEST']]) {
    const base = bases.find((o) => id(o) === name), initial = read('g0-pre-h', artifact)
    // Name -> image over containers and initContainers, both directions; every image must be a non-empty string.
    const images = (o) => ['containers', 'initContainers'].flatMap((list) => (o.spec?.template?.spec?.[list] ?? []).map((c) => [`${list}/${c.name}`, c.image]))
    const rendered = images(base), packaged = images(initial)
    if (!equal(Object.fromEntries(rendered), Object.fromEntries(packaged)) || rendered.length !== packaged.length || [...rendered, ...packaged].some(([, image]) => typeof image !== 'string' || !image)) stop(`overlay image differs from package ${artifact} ${name}`) // guard: server-overlay-image
  }
  const labels = Object.fromEntries(Object.entries(ns.metadata.labels ?? {}).filter(([name]) => name.startsWith('pod-security.kubernetes.io/')))
  if (!Object.keys(labels).length) stop('pod security labels absent') // guard: server-security-labels
  const ingressClass = call(['get', 'IngressClass/' + scratchIngressClass, '--ignore-not-found', '-o', 'name'])
  if (ingressClass.error || ingressClass.signal || ingressClass.status !== 0 || ingressClass.stderr || ingressClass.stdout?.trim()) stop('scratch IngressClass exists or unreadable') // guard: server-ingress-class
  let uid, original, createAttempted = false
  const result = { inputs: {}, expectations: {} }
  try {
    const readNamespace = () => call(['get', 'Namespace/' + namespace, '--ignore-not-found', '-o', 'json'])
    const existing = readNamespace()
    if (existing.error || existing.status !== 0 || existing.stderr || existing.stdout?.trim()) stop('scratch namespace exists or unreadable') // guard: server-namespace-absent
    // Persist the name before create: a timed-out create may already have reached the API.
    writeFileSync(output + '.scratch-namespace.json', JSON.stringify({ namespace }) + '\n', { flag: 'wx', mode: 0o600 })
    createAttempted = true
    const created = object(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace, labels } })
    uid = created.metadata?.uid
    if (typeof uid !== 'string' || !uid) stop('namespace UID') // guard: server-uid
    recordCreatedObject(output + '.created-objects.json', created)
    object(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'no-pods', namespace }, spec: { hard: { pods: '0' } } })
    const deadline = now() + 60000
    const quotaReason = 'quota not enforced'
    const quotaRetryBudget = loopRetryBudget(deadline, quotaReason)
    let quota
    do {
      quota = object(['get', 'ResourceQuota/no-pods', '-n', namespace, '-o', 'json'], undefined, quotaRetryBudget)
      if (quota.status?.hard?.pods === '0') break
      sleep(1000)
    } while (now() < deadline)
    if (quota.status?.hard?.pods !== '0') stop(quotaReason) // guard: server-quota
    const finalProjection = (o) => {
      const projected = structuredClone(seedProjection(o))
      const value = { kind: o.kind, ...projected, metadata: { name: o.metadata.name, ...projected.metadata } }
      if (value.metadata.annotations) {
        delete value.metadata.annotations['deployment.kubernetes.io/revision']
        if (!Object.keys(value.metadata.annotations).length) delete value.metadata.annotations
      }
      return value
    }
    const initialValues = new WeakMap()
    seedObjectSequence(bases.map(rewrite), refs, breakglass, {
      command: (a, o) => command(a, o === undefined ? undefined : JSON.parse(o)), get, apply, now, sleep,
      prepareBase: (o) => {
        const base = { apiVersion: o.apiVersion, ...finalProjection(get(o)) }
        initialValues.set(o, base)
        return inScratch(base)
      },
      // Compare plain applies with their initial server values, including defaults.
      project: (o) => finalProjection(initialValues.get(o) ?? o),
      fidelityEntries: nonStatus,
    })
    const assertTarget = (artifact) => {
      if (!targets.has(id(artifact)) || artifact.metadata.namespace !== liveNamespace) stop('artifact target') // guard: server-artifact
    }
    const admit = (artifact, manager = live) => {
      assertTarget(artifact)
      const fresh = get(artifact)
      const r = call(applyArgs(manager, true), rewrite(artifact))
      if (r.status === 0) {
        const admitted = JSON.parse(success(r))
        if (!fresh.metadata.uid || admitted.metadata.uid !== fresh.metadata.uid) stop('dry-run UID mismatch') // guard: server-admission-uid
        return { suffix: 'delta', value: admissionDelta(fresh, admitted) }
      }
      const rejection = classifyRejection(r.stderr ?? '', artifact)
      if (r.error || r.signal || rejection?.classification !== 'conflict') stop('unclassified rejection') // guard: server-rejection
      const managers = [...new Set(rejection.managers)]
      if (managers.length !== 1) stop('multiple conflict managers') // guard: server-managers
      return { suffix: 'rejection', value: { paths: rejection.paths, manager: managers[0] } }
    }
    const selected = []
    const walk = (tree, path = []) => {
      if (!Object.keys(tree).length || Object.hasOwn(tree, '.')) selected.push(path)
      for (const [token, child] of Object.entries(tree)) if (token !== '.') walk(child, [...path, token])
    }
    const breakglassEntry = refs.find((o) => id(o) === service).metadata.managedFields.find((e) => e.manager === bg && e.operation === 'Apply')
    if (!breakglassEntry) stop('breakglass Apply entry absent') // guard: server-breakglass-entry
    walk(breakglassEntry.fieldsV1)
    selected.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'))
    const owners = (post) => (post ? [live] : [live, bg]).map((manager) => ({ manager, operation: 'Apply', required: true }))
    const serviceBase = bases.find((o) => id(o) === service)
    const serviceProjection = seedProjection(get(serviceBase))
    const assertServiceOwners = (current, post) => {
      if (!equal(ownerList(current.metadata.managedFields), ownerList(owners(post)))) stop(post ? 'post-h Service owners' : 'pre-h Service owners') // guard: server-service-owners
    }
    const assertServiceProjection = (current) => {
      if (!equal(seedProjection(current), serviceProjection)) stop('post-h Service projection') // guard: server-service-projection
    }
    const handoverInputs = {
      'release-selected': { [service]: { manager: live, paths: selected } },
      'undo-selected': { [service]: { manager: bg, paths: selected } },
      'pre-h-allowlist': { [service]: owners(false) },
      'post-h-allowlist': { [service]: owners(true) },
    }
    const collectInputs = (checkpoint) => {
      const deltas = {}, allowlist = {}
      for (const base of bases) {
        const admission = admit(base)
        if (admission.suffix !== 'delta') stop('verifier conflict') // guard: server-verifier
        deltas[id(base)] = admission.value
        allowlist[id(base)] = ownerList(get(base).metadata.managedFields)
      }
      if (checkpoint === 'pre-h' && deltas[service].length) stop('pre-h Service delta') // guard: server-pre-service
      result.inputs[checkpoint] = { deltas, allowlist, ...handoverInputs }
    }
    for (const step of plan) {
      if (step.phase === 'p0b') {
        apply(bound('ph', 'HANDOVER_ARTIFACT'), bg)
      }
      if (['p0', 'p0b'].includes(step.phase)) {
        const post = step.phase === 'p0b'
        const current = get(serviceBase)
        assertServiceOwners(current, post)
        assertServiceProjection(current)
        collectInputs(post ? 'post-h' : 'pre-h')
      }
      const expectations = result.expectations[step.phase] = {}
      // Scheduled operations go first, with GET/dry-run/apply interleaved. Other admissions
      // use the resulting checkpoint state; paired restores therefore see the mutation.
      for (const name of [...new Set([...step.applies, ...step.admits])]) {
        const artifact = bound(step.phase, name), admission = admit(artifact)
        expectations[`${name}.${admission.suffix}.json`] = admission.value
        if (step.applies.includes(name)) {
          if (admission.suffix !== 'delta') stop(`scheduled conflict ${step.phase}/${name}`) // guard: server-scheduled
          apply(rewrite(artifact))
          if (artifact.kind === 'Deployment') {
            const post = admit(bound(step.phase, name))
            expectations[`post-apply/deployment/${name}.${post.suffix}.json`] = post.value
          }
        }
      }
      // Re-admissions for the next gate whose same-named top-level file encodes this step's PRE-apply state.
      for (const name of step.readmit.filter((a) => step.applies.includes(a))) {
        const admission = admit(bound(step.phase, name))
        expectations[`post-apply/${name}.${admission.suffix}.json`] = admission.value
      }
      if (step.phase === 'p0') {
        // PU (A7): "assert pre-H co-ownership restored and WITHDRAW non-forced dry-run conflicts naming .spec.selector".
        // The restored pre-H state is this p0 state; the scratch run does not replay H and its undo. WITHDRAW stays out
        // of the p0 admits (L179); pu/ is the separate expectation for the PU undo check.
        // G0 (procedure L186-L190): the undo artifact's server dry-run as ok-173-breakglass at the pre-H state must be
        // warning-free, on the snapshot UID and resourceVersion, with zero value delta and the breakglass v1 Apply
        // field set unchanged; otherwise STOP before H. success() already refuses a rejection, warning or failure.
        const undoArtifact = bound('p0', 'HANDOVER_UNDO_ARTIFACT')
        assertTarget(undoArtifact)
        const snapshot = get(undoArtifact)
        const undone = JSON.parse(success(call(applyArgs(bg, true), rewrite(undoArtifact))))
        expectations['undo/HANDOVER_UNDO_ARTIFACT.delta.json'] = assertUndoDryRun(snapshot, undone)
        const pu = admit(bound('pu', 'WITHDRAW'))
        // PU applies the H undo; the oracle does not replay H+undo (known limitation) but binds its bytes.
        bound('pu', 'HANDOVER_UNDO_ARTIFACT')
        if (!equal(pu, { suffix: 'rejection', value: { paths: ['.spec.selector'], manager: bg } })) stop('pu WITHDRAW must conflict on .spec.selector') // guard: server-pu-withdraw
        result.expectations.pu = { 'WITHDRAW.rejection.json': pu.value }
      }
      const checkpoint = verifierCheckpoints[step.phase]
      if (checkpoint) {
        // WITHDRAW changes the Service selector while preserving its post-H owners.
        assertServiceOwners(get(serviceBase), true)
        collectInputs(checkpoint)
      }
    }
    result.expectations['unscheduled.json'] = { artifacts: unscheduledArtifacts, notAdmitted: recoveryStatus === 'blocked' ? recoveryArtifacts : [] }
    result.expectations['package-bindings.json'] = bindings
    result.expectations['overlay-render.json'] = { sha256: sha256(overlayRender) }
  } catch (error) { original = error; throw error }
  finally {
    if (createAttempted) {
      try {
        log(`cleanup namespace ${namespace}`)
        const read = (retryBudget) => {
          const r = call(['get', 'Namespace/' + namespace, '--ignore-not-found', '-o', 'json'], undefined, retryBudget)
          if (r.error || r.signal || r.status !== 0 || r.stderr) stop(`cleanup read ${namespace}`) // guard: server-cleanup-read
          return r.stdout?.trim() ? JSON.parse(r.stdout) : null
        }
        if (!uid) {
          const found = read()
          uid = found?.metadata?.uid
          if (uid) recordCreatedObject(output + '.created-objects.json', found)
        }
        if (uid) command(['delete', '--raw', `/api/v1/namespaces/${namespace}`, '-f', '-'], { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid } })
        const deadline = now() + 120000
        const reason = `cleanup timeout namespace ${namespace}`
        const retryBudget = loopRetryBudget(deadline, reason)
        let remaining
        do {
          remaining = read(retryBudget)
          if (!remaining) break
          sleep(1000)
        } while (now() < deadline)
        if (remaining) stop(reason) // guard: server-cleanup-timeout
        log(`cleanup namespace ${namespace} gone`)
      } catch (cleanup) { if (original) log(`cleanup namespace ${namespace}: ${cleanup.message}`); else throw cleanup }
    }
  }

  writeExpectations(output, result)
  return result
}
