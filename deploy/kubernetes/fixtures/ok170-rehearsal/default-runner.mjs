import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { seedFixture } from './seed-cases.mjs'

// A subprocess boundary, not an injected runner: target.mjs still owns every spawn.
function withDefaultKubectl(m, f, fn) {
  const s = seedFixture(m, f), bin = join(f.dir, 'default-bin')
  mkdirSync(bin)
  const journal = join(f.dir, 'default-argv'), state = join(f.dir, 'default-marker')
  writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const {readFileSync,writeFileSync,existsSync,appendFileSync}=require('node:fs')
const raw=process.argv.slice(2)
appendFileSync(${JSON.stringify(journal)},JSON.stringify(raw)+'\\n')
const a=raw.slice(2).filter(x=>!x.startsWith('--request-timeout='))
const state=${JSON.stringify(state)}
if(a[0]==='config') console.log(${JSON.stringify(JSON.stringify(f.kube))})
else if(a.includes('namespace') && a.includes('kube-system')) console.log('expected-uid')
else if(a.includes('nodes')) console.log(${JSON.stringify(JSON.stringify(f.nodes))})
else if(a[0]==='kustomize') console.log(${JSON.stringify(s.render.map((o) => JSON.stringify(o)).join('\n---\n'))})
else if(a[0]==='create') {
 const o=JSON.parse(readFileSync(0,'utf8')); o.metadata.uid='marker-created-uid'
 writeFileSync(state,JSON.stringify(o)); console.log(JSON.stringify(o))
} else if(a.includes('configmap') || a.includes('ConfigMap/ok170-rehearsal-marker')) console.log(existsSync(state)?readFileSync(state,'utf8'):'')
else if(a[0]==='apply') {
 const o=JSON.parse(readFileSync(0,'utf8'))
 if(o.kind!=='Namespace') process.exit(9)
} else if(a.includes('Namespace/openkubes-console') && !a.includes('--ignore-not-found')) console.log('{"metadata":{"uid":"namespace-created-uid"}}')
else if(a.some(x=>x.startsWith('CustomResourceDefinition/'))) process.exit(7)
else console.log('')
`, { mode: 0o700 })
  const saved = { ...process.env }
  try {
    // Discard ambient kubectl configuration so only this fixture can be reached.
    for (const key of Object.keys(process.env)) if (key === 'KUBECONFIG' || key.startsWith('KUBECTL_')) delete process.env[key]
    process.env.PATH = bin + ':' + saved.PATH
    return fn(s, () => readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse))
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}
export function defaultSeedSetup(m, f, after = () => {}) {
  return withDefaultKubectl(m, f, (s, calls) => {
    // The intentional boundary comes after assertSetupAbsent, createMarker and first apply.
    assert.throws(() => m.seed(f.config, s.out, { nonce: 'nonce' }), (error) => {
      assert.ok(!error.message.includes('kubeconfig changed or unchecked'), error.message)
      return error.message === 'STOP seed prerequisite CustomResourceDefinition/clusters.postgresql.cnpg.io'
    })
    const argv = calls()
    assert.ok(argv.some((a) => a.includes('Namespace/openkubes-console') && a.includes('--ignore-not-found')))
    assert.equal(argv.filter((a) => a[2] === 'create').length, 1)
    assert.equal(argv.filter((a) => a[2] === 'apply').length, 1)
    const records = JSON.parse(readFileSync(join(s.out, 'created-objects.json'), 'utf8'))
    assert.deepEqual(records.map((o) => [o.kind, o.uid]), [['ConfigMap', 'marker-created-uid'], ['Namespace', 'namespace-created-uid']])
    after(calls)
  })
}
export function requestTimeoutCase(m, f) {
  defaultSeedSetup(m, f, (calls) => {
    for (const args of [
      ['get', 'nodes'],
      ['get', 'nodes', '--request-timeout=7s'],
      ['get', 'nodes', '--request-timeout', '8s'],
      ['exec', 'pod', '--', 'echo', '--request-timeout=remote'],
      ['exec', 'pod', '--request-timeout=9s', '--', 'echo'],
    ]) m.kubectl(f.config, args, undefined, process.env, { nonce: 'nonce' })
    for (const args of calls()) {
      const end = args.indexOf('--') < 0 ? args.length : args.indexOf('--')
      const flags = args.slice(0, end).filter((a) => a === '--request-timeout' || a.startsWith('--request-timeout='))
      assert.equal(flags.length, 1, JSON.stringify(args))
    }
    const tail = calls().filter((a) => a[2] === 'get' && a[3] === 'nodes')
    assert.ok(tail.some((a) => a.includes('--request-timeout=7s')))
    assert.ok(tail.some((a) => a.includes('--request-timeout') && a.includes('8s')))
    assert.ok(calls().some((a) => a.includes('--request-timeout=9s')))
  })
}
export function processBoundCase(m, f) {
  const bin = join(f.dir, 'hang-bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}\nprocess.on('SIGTERM',()=>{}); setInterval(()=>{},1000)\n`, { mode: 0o700 })
  m.checkTarget(f.config, { setup: true, run: f.run, inherited: {} })
  const original = childProcess.spawnSync
  let result
  try {
    childProcess.spawnSync = (cmd, args, options) => {
      assert.equal(cmd, 'kubectl')
      assert.equal(options.timeout, 330_000)
      assert.equal(options.killSignal, 'SIGKILL')
      // Keep the production options assertion above; shorten only the test's real hang.
      result = original(cmd, args, { ...options, timeout: 100 })
      return result
    }
    syncBuiltinESMExports()
    assert.throws(() => m.kubectl(f.config, ['get', 'nodes'], undefined, { PATH: bin }), /STOP target kubectl command failed/)
    assert.equal(result.error.code, 'ETIMEDOUT')
    assert.equal(result.signal, 'SIGKILL')
  } finally { childProcess.spawnSync = original; syncBuiltinESMExports() }
}
