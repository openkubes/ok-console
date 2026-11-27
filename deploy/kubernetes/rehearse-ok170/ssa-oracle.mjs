import { checkTarget, targetEnvironment, context, recordCreatedObject } from './target.mjs'
import { spawnSync } from 'node:child_process'
import { gateDelta, oraclePartials, writeExpectations } from './expectations.mjs'
import { isDeepStrictEqual as equal } from 'node:util'

const stop = (phase, name) => { throw new Error(`STOP expectations oracle ${phase}/${name}`) }
const field = (path) => path.map((p) => typeof p === 'string' ? '.' + p : `[name=${JSON.stringify(p.name)}]`).join('')
function conflictItems(stderr) {
  const first = /^(?:error: |Error from server \(Conflict\): )Apply failed with (\d+) conflicts?: /.exec(stderr)
  if (!first) return []
  const body = stderr.slice(first[0].length).split('\nPlease review the fields above--')[0].trimEnd()
  let manager
  const items = []
  for (const line of body.split('\n')) {
    const block = /^(?:- )?conflicts? with "([^"\r\n]+)"(?: using [A-Za-z0-9./-]+)?:\s*(\.[^\r\n]+)?$/.exec(line)
    if (block) { manager = block[1]; if (block[2]) items.push([manager, block[2]]) }
    else if (manager && /^- \./.test(line)) items.push([manager, line.slice(2).trim()])
    else return []
  }
  return items.length === Number(first[1]) ? items : []
}
/** Coordinator-only live proof. run returns stdout or {status,stdout,stderr}.
 * The default adapter keeps rejection status without weakening target.kubectl.
 * No namespace is created until the post-setup target check has passed.
 */
function oracleKubectl(config, args, input, inherited, { nonce }) {
  checkTarget(config, { nonce, inherited })
  return spawnSync('kubectl', ['--context', context, ...args], { input, env: targetEnvironment(config, inherited), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}
export function runSsaOracle(config, result, packages, { nonce, recordPath, output, run = oracleKubectl, check = checkTarget, inherited = process.env } = {}) {
  if (typeof nonce !== 'string' || !/^[a-z0-9][a-z0-9-]{0,24}$/.test(nonce)) throw new Error('STOP expectations oracle nonce') // guard: oracle-nonce
  check(config, { nonce, inherited }) // guard: oracle-target
  const call = (args, input) => {
    const response = run(config, args, input === undefined ? undefined : JSON.stringify(input), inherited, { nonce })
    return typeof response === 'string' ? { status: 0, stdout: response, stderr: '' } : response
  }
  const must = (args, input, phase) => {
    const response = call(args, input)
    if (response.status !== 0) stop(phase, 'setup') // guard: oracle-command
    return JSON.parse(response.stdout)
  }
  const oracle = {}
  for (const [phase, objects] of Object.entries(result.checkpoints)) {
    if (!/^[a-z0-9-]+$/.test(phase)) stop(phase, 'checkpoint') // guard: oracle-phase
    const namespace = `ok170-ssa-oracle-${nonce}-${phase}`
    const ns = must(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } }, phase)
    let uid
    try {
      uid = ns.metadata?.uid
      if (typeof uid !== 'string' || !uid) stop(phase, 'namespace UID') // guard: oracle-uid
      recordCreatedObject(recordPath, ns)
      must(['create', '-f', '-', '-o', 'json'], { apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'no-pods', namespace }, spec: { hard: { pods: '0' } } }, phase)
      const rewrite = (object) => ({ ...object, metadata: { ...object.metadata, namespace } })
      const snapshots = new Map()
      for (const object of objects) {
        let snapshot
        for (const partial of oraclePartials(object)) snapshot = must(['apply', '--server-side', '--force-conflicts=false', `--field-manager=${partial.manager}`, '--show-managed-fields', '-f', '-', '-o', 'json'], rewrite(partial.object), phase)
        // Detect defaults and incomplete reconstruction before admitting anything.
        if (!snapshot || gateDelta(object, snapshot).length) stop(phase, `${object.kind}/${object.metadata.name}/reconstruction`) // guard: oracle-reconstruction
        snapshots.set(`${object.kind}/${object.metadata.name}`, snapshot)
      }
      oracle[phase] = {}
      for (const [filename, expected] of Object.entries(result.expectations[phase])) {
        const name = filename.replace(/\.(delta|rejection)\.json$/, '')
        const artifact = packages[name]
        const response = call(['apply', '--server-side', '--dry-run=server', '--field-manager=ok-172-live', '--force-conflicts=false', '--show-managed-fields', '-f', '-', '-o', 'json'], rewrite(artifact))
        let actual
        if (filename.endsWith('.rejection.json')) {
          const items = conflictItems(response.stderr ?? '').map(([manager, path]) => JSON.stringify([manager, path])).sort()
          const wanted = expected.conflicts.map((c) => JSON.stringify([c.manager, field(c.path)])).sort()
          if (response.status === 0 || !items.length || !equal(items, wanted)) stop(phase, name) // guard: oracle-rejection
          actual = { rejection: 'conflict', conflicts: expected.conflicts }
        } else {
          if (response.status !== 0) stop(phase, name) // guard: oracle-admission
          actual = gateDelta(snapshots.get(`${artifact.kind}/${artifact.metadata.name}`), JSON.parse(response.stdout))
          if (!equal(actual, expected)) stop(phase, name) // guard: oracle-delta
        }
        oracle[phase][name + '.json'] = { matched: true, result: actual }
      }
    } finally {
      if (uid) {
        const response = call(['delete', '--raw', `/api/v1/namespaces/${namespace}`, '-f', '-'], { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid } })
        if (response.status !== 0) stop(phase, 'cleanup') // guard: oracle-cleanup
      }
    }
  }
  writeExpectations(output, { oracle })
  return { oracle }
}
