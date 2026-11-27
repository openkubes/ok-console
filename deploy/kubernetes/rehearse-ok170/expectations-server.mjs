import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, mkdtempSync, chmodSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual as equal } from 'node:util'
import { checkTarget, targetEnvironment, context, recordCreatedObject } from './target.mjs'
import { loadReferences, referencePartial, mergeState, ownershipUpdates, fidelityDiff, referenceNames } from './seed.mjs'
import { parse } from '../recovery-image.mjs'
import { gateDelta, checkpointPlan, unscheduledArtifacts, recoveryArtifacts, writeExpectations } from './expectations.mjs'

const stop = (reason) => { throw new Error(`STOP expectations ${reason}`) }
const live = 'ok-172-live', bg = 'ok-173-breakglass', service = 'Service/observed-state-producer'
const id = (o) => `${o.kind}/${o.metadata.name}`
const nonStatus = (entries) => entries.filter((e) => e.subresource !== 'status')
const ownerList = (entries) => {
  const result = nonStatus(entries).map((e) => ({ manager: e.manager, operation: e.operation, ...(e.subresource ? { subresource: e.subresource } : {}), required: true }))
  return result.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)
}
const bounded = (args) => [...args, '--request-timeout=15s']
function serverKubectl(config, args, input, inherited, { nonce }) {
  // The checks' own reads are bounded as well as the operation itself.
  checkTarget(config, { nonce, inherited, run: (c, a, i, env) => {
    const r = spawnSync('kubectl', ['--context', context, ...bounded(a)], { input: i, env: targetEnvironment(c, env), encoding: 'utf8', timeout: 20000 })
    if (r.error || r.status !== 0) stop('target command')
    return r.stdout
  } })
  return spawnSync('kubectl', ['--context', context, ...args], { input, env: targetEnvironment(config, inherited), encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024 })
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
export function serverExpectations(config, packagesDir, output, { nonce = process.env.OK170_RUN_NONCE, run = serverKubectl, check, inherited = process.env, now = () => Date.now(), sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), log = console.error } = {}) {
  if (typeof nonce !== 'string' || !/^[a-z0-9][a-z0-9-]{0,24}$/.test(nonce)) stop('nonce') // guard: server-nonce
  output = resolve(output)
  if (lstatSync(output, { throwIfNoEntry: false }) || lstatSync(output + '.created-objects.json', { throwIfNoEntry: false })) stop('output exists') // guard: server-output
  for (let p = dirname(output); ; p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) stop('symlink output') // guard: server-output-link
    if (p === dirname(p)) break
  }
  const call = (args, object) => {
    const r = run(config, bounded(args), object === undefined ? undefined : JSON.stringify(object), inherited, { nonce })
    return typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : r
  }
  const success = (r) => {
    if (r.error || r.signal || r.status !== 0 || r.stderr !== '' || !r.stdout?.trim()) stop('kubectl failed, stderr or empty stdout') // guard: server-success
    return r.stdout
  }
  const command = (args, object) => success(call(args, object))
  const object = (args, input) => JSON.parse(command(args, input))
  if (check) check(config, { nonce, inherited })
  else checkTarget(config, { nonce, inherited, run: (c, a) => command(a) })
  const namespace = `ok170-exp-${nonce}`
  const rewrite = (o) => ({ ...o, metadata: { ...o.metadata, namespace } })
  const get = (o) => object(['get', id(o), '-n', namespace, '--show-managed-fields', '-o', 'json'])
  const applyArgs = (manager, dry = false) => ['apply', '--server-side', '--force-conflicts=false', `--field-manager=${manager}`, ...(dry ? ['--dry-run=server'] : []), '--show-managed-fields', '-f', '-', '-o', 'json']
  const apply = (o, manager = live) => object(applyArgs(manager), rewrite(o))
  const root = join(packagesDir, 'rehearsal-packages')
  const read = (packageName, name) => JSON.parse(readFileSync(join(root, packageName, name + '.json'), 'utf8'))
  const rendered = parse('yaml', command(['kustomize', join(packagesDir, 'overlay')]), 'STOP expectations render')
  const breakglass = parse('yaml', command(['kustomize', join(config.reviewedCheckout, 'deploy/kubernetes/overlays/ok-shared-breakglass')]), 'STOP expectations breakglass render')
  const targets = referenceNames.filter((n) => !n.startsWith('Ingress/'))
  const bases = rendered.filter((o) => targets.includes(id(o)))
  const ns = rendered.find((o) => o.kind === 'Namespace' && o.metadata.name === 'openkubes-console')
  if (!ns || targets.some((n) => bases.filter((o) => id(o) === n).length !== 1)) stop('render inventory') // guard: server-inventory
  const allRefs = loadReferences(config)
  const refs = allRefs.filter((o) => targets.includes(id(o)))
  const recoveryStatus = read('g0-post-h', 'manifest').recovery.status
  const plan = checkpointPlan(recoveryStatus)
  // Pin the initial deployment values to the package's C0/P0 rather than a later overlay image.
  for (const [name, artifact] of [['Deployment/ok-console', 'C0_ROLLBACK'], ['Deployment/observed-state-producer', 'P0_MANIFEST']]) {
    const base = bases.find((o) => id(o) === name), initial = read('g0-pre-h', artifact)
    for (const c of base.spec.template.spec.containers) c.image = initial.spec.template.spec.containers.find((x) => x.name === c.name).image
  }
  let uid, original
  const result = { inputs: {}, expectations: {} }
  try {
    const created = object(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace, labels: ns.metadata.labels } })
    uid = created.metadata?.uid
    if (typeof uid !== 'string' || !uid) stop('namespace UID') // guard: server-uid
    recordCreatedObject(output + '.created-objects.json', created)
    object(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'no-pods', namespace }, spec: { hard: { pods: '0' } } })
    const deadline = now() + 60000
    while (object(['get', 'ResourceQuota/no-pods', '-n', namespace, '-o', 'json']).status?.hard?.pods !== '0') {
      if (now() >= deadline) stop('quota not enforced') // guard: server-quota
      sleep(1000)
    }
    const plans = refs.map((ref) => {
      const base = bases.find((o) => id(o) === id(ref)), final = structuredClone(base)
      const entries = nonStatus(ref.metadata.managedFields).map((entry) => {
        const source = ref.kind === 'Service' && entry.manager === bg ? breakglass.find((o) => id(o) === id(ref)) : base
        const partial = referencePartial(source, ref, entry.fieldsV1, [])
        mergeState(final, partial)
        return { entry, partial: { ...partial, apiVersion: base.apiVersion, kind: base.kind, metadata: { ...partial.metadata, name: base.metadata.name, namespace } } }
      })
      return { ref, base, final, entries }
    })
    for (const p of plans) apply(p.final)
    const settleDeadline = now() + 60000
    let bad
    do {
      for (const p of plans) {
        for (const { entry } of p.entries.filter(({ entry }) => entry.operation === 'Update')) {
          for (const { path, finalValue, remove } of ownershipUpdates(entry.fieldsV1, p.final)) {
            const temporary = remove ? null : typeof finalValue === 'number' ? finalValue + 1 : typeof finalValue === 'boolean' ? !finalValue : typeof finalValue === 'string' ? finalValue + '-ok170-temporary' : {}
            const patch = (ops) => {
              // kubectl opens --patch-file itself; spawnSync stdin is a socket.
              const dir = mkdtempSync(join(tmpdir(), 'ok170-exp-patch-'))
              try {
                chmodSync(dir, 0o700)
                const file = join(dir, 'patch.json')
                writeFileSync(file, JSON.stringify(ops), { flag: 'wx', mode: 0o600 }); chmodSync(file, 0o600)
                return command(['patch', id(p.base), '-n', namespace, '--type=json', `--field-manager=${entry.manager}`, `--patch-file=${file}`])
              } finally { rmSync(dir, { recursive: true, force: true }) }
            }
            patch([{ op: remove ? 'remove' : 'replace', path, ...(remove ? {} : { value: temporary }) }])
            patch([{ op: remove ? 'add' : 'replace', path, value: finalValue }])
          }
        }
        for (const { entry, partial } of p.entries.filter(({ entry }) => entry.operation === 'Apply')) apply(partial, entry.manager)
      }
      bad = plans.find((p) => {
        const diff = fidelityDiff(nonStatus(p.ref.metadata.managedFields), nonStatus(get(p.base).metadata.managedFields))
        return diff.entries.length || diff.managers.missing.length || diff.managers.extra.length
      })
      if (!bad) break
      if (now() >= settleDeadline) stop(`scratch fidelity ${id(bad.base)}`) // guard: server-fidelity
      sleep(1000)
    } while (true)
    const admit = (artifact) => {
      if (!targets.includes(id(artifact)) || artifact.metadata.namespace !== 'openkubes-console') stop('artifact target') // guard: server-artifact
      const fresh = get(artifact)
      const r = call(applyArgs(live, true), rewrite(artifact))
      if (r.status === 0) return { suffix: 'delta', value: admissionDelta(fresh, JSON.parse(success(r))) }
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
    walk(refs.find((o) => id(o) === service).metadata.managedFields.find((e) => e.manager === bg && e.operation === 'Apply').fieldsV1)
    selected.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'))
    const owners = (post) => (post ? [live] : [live, bg]).map((manager) => ({ manager, operation: 'Apply', required: true }))
    for (const step of plan) {
      if (step.phase === 'p0b') {
        const restore = read('g0-post-h', 'HANDOVER_UNDO_ARTIFACT'), release = read('g0-post-h', 'HANDOVER_ARTIFACT')
        apply(restore, live); apply(release, bg)
      }
      if (['p0', 'p0b'].includes(step.phase)) {
        const post = step.phase === 'p0b', deltas = {}, allowlist = {}
        for (const base of bases) {
          const admission = admit(base)
          if (admission.suffix !== 'delta') stop('verifier conflict') // guard: server-verifier
          deltas[id(base)] = admission.value
          allowlist[id(base)] = ownerList(get(base).metadata.managedFields)
        }
        if (!post && deltas[service].length) stop('pre-h Service delta') // guard: server-pre-service
        for (const ref of allRefs.filter((o) => o.kind === 'Ingress')) allowlist[id(ref)] = ownerList(ref.metadata.managedFields)
        allowlist[service] = owners(post)
        result.inputs[post ? 'post-h' : 'pre-h'] = { deltas, allowlist, 'release-selected': { [service]: { manager: live, paths: selected } }, 'undo-selected': { [service]: { manager: bg, paths: selected } }, 'pre-h-allowlist': { [service]: owners(false) }, 'post-h-allowlist': { [service]: owners(true) } }
      }
      const packageName = step.phase === 'p0' ? 'g0-pre-h' : step.phase === 'g2r' || step.phase === 'g3-withdraw' || step.phase === 're' || step.phase === 'rb' ? 'post-upgrade' : step.phase === 'g3-forward' ? 'rollback' : step.phase === 'g3-restore' ? 'forward' : 'g0-post-h'
      const expectations = result.expectations[step.phase] = {}
      // Scheduled operations go first, with GET/dry-run/apply interleaved. Other admissions
      // use the resulting checkpoint state; paired restores therefore see the mutation.
      for (const name of [...new Set([...step.applies, ...step.admits])]) {
        const artifact = read(packageName, name), admission = admit(artifact)
        expectations[`${name}.${admission.suffix}.json`] = admission.value
        if (step.applies.includes(name)) {
          if (admission.suffix !== 'delta') stop(`scheduled conflict ${step.phase}/${name}`) // guard: server-scheduled
          apply(artifact)
        }
      }
    }
    result.expectations['unscheduled.json'] = { artifacts: unscheduledArtifacts, notAdmitted: recoveryStatus === 'blocked' ? recoveryArtifacts : [] }
  } catch (error) { original = error; throw error }
  finally {
    if (uid) {
      try { command(['delete', '--raw', `/api/v1/namespaces/${namespace}`, '-f', '-'], { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid } }) }
      catch (cleanup) { if (original) log(cleanup.message); else throw cleanup }
    }
  }
  writeExpectations(output, result)
  return result
}
