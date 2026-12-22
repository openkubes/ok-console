// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { successResponse } from '../../bff/contract.mjs'
import { createEnrollmentHttp } from '../../bff/enrollment/http.mjs'
import { ENROLLMENT_PATH } from '../../bff/enrollment/settings.mjs'
import { clusterListProjection, evidenceProjection } from '../../bff/presentation.mjs'
import { digestSessionValue } from '../../bff/security/session.mjs'
import { OPERATIONS } from './enrollment-row.mjs'

const runbook = readFileSync(new URL('../../deploy/kubernetes/overlays/ok-shared-live/remote-leaf-rotation.md', import.meta.url), 'utf8')
const blocks = [...runbook.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(match => match[1])
const snippets = [...runbook.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map(match => match[1])
const flagsIn = text => [...text.matchAll(/--([a-z][a-z0-9-]*)/g)].map(match => match[1])

const functions = [...blocks.join('\n').matchAll(/^([a-z_]+)\(\) [{(](?:.* [})](?: +#.*)?$|.*\n[\s\S]*?^[})]$)/gm)].map(match => ({ name: match[1], text: match[0] }))

// The runbook's own functions over a small model of kubectl, helm, openssl and the database tool.
// A certificate is the text "leaf-<name>", which is also its fingerprint.
const MODEL = `
kt() {
  case "$*" in
    *"\${KT_FAILS:-nothing fails}"*) echo 'Forbidden' >&2; return 1 ;;
    *'get deployment'*) printf '{"spec":{"template":{"spec":{"containers":[{"name":"producer","image":"%s"}],"volumes":[{"name":"tls","secret":{"secretName":"%s"}}]}}}}' "\${LIVE_IMAGE:-$IMAGE}" "$LIVE_SECRET" ;;
    *'get secret'*'-o name') printf '%s' "\${FOUND:-}" ;;
    *"get secret $OLD_SECRET"*) printf '%s' "\${OLD_LEAF-leaf-old}" | base64 ;;
  esac
}
ht() {
  echo "$1" >> "$WORK/helm.log"
  case "$*" in
    *"\${HT_FAILS:-nothing fails}"*) return 1 ;;
    history*) printf '%s' "$HISTORY" ;;
    'get manifest'*) printf '%s\n' "$MANIFEST" ;;
    'get values'*'--revision 6'*) printf '%s' "$VALUES6" ;;
    rollback*) HISTORY="[$BASE,$OURS,{\\"revision\\":7,\\"chart\\":\\"observer-1\\",\\"status\\":\\"deployed\\"}]" MANIFEST=\${ROLLED_BACK:-baseline} LIVE_SECRET=$OLD_SECRET ;;
  esac
}
openssl() {
  local input
  if [ "$1" = s_client ]; then printf '%s' "$SERVED"; return; fi
  if [ "$2" = -in ]; then input=$(cat "$3"); else input=$(cat); fi
  [[ "$input" == leaf-* ]] || return 1
  if [[ "$*" == *-checkend* ]]; then [[ "$input" != *expired ]] || return 1; fi
  if [[ "$*" == *-fingerprint* ]]; then echo "sha256 Fingerprint=$input"; fi
}
timeout() { shift; "$@"; }
row() { inspections=$(($(cat "$WORK/inspections" 2>/dev/null || echo 0) + 1)); echo "$inspections" > "$WORK/inspections"; answer "$inspections"; }
sleep() { :; }
NS=ns OBS=observer REV=5 OLD_SECRET=secret-old NEW_SECRET=secret-new IMAGE=image@1 OLD_FP=leaf-old EXPECTED_UID=uid ID=() HOST=host
BASE='{"revision":5,"chart":"observer-1","status":"superseded"}' OURS='{"revision":6,"chart":"observer-1","status":"deployed"}'
VALUES6='{"image":"image@1","tls":{"existingSecret":"secret-new"},"hosting":null}'
HISTORY="[$BASE,$OURS]" MANIFEST=new LIVE_SECRET=$NEW_SECRET SERVED=leaf-new
echo '{"image":"image@1","tls":{"existingSecret":"secret-old"}}' > "$WORK/values-before.json"
echo baseline > "$WORK/manifest-before.yaml"
echo leaf-old > "$WORK/old.crt"
`
const BASELINE = `HISTORY='[{"revision":5,"chart":"observer-1","status":"deployed"}]' MANIFEST=baseline LIVE_SECRET=$OLD_SECRET`

// Runs one call as a condition, where Bash ignores `set -e`, and returns its exit status and the Helm commands used.
const call = (command, setup = '') => {
  const work = mkdtempSync(join(tmpdir(), 'runbook-'))
  try {
    const own = functions.filter(({ name }) => !['kt', 'ht', 'kc', 'row', 'save_state'].includes(name)).map(({ text }) => text).join('\n')
    const { stdout, stderr } = spawnSync('bash', ['-c', `set -Eeuo pipefail\n${own}\n${MODEL}\n${setup}\nif ${command} > /dev/null; then echo 0; else echo "$?"; fi`],
      { env: { PATH: process.env.PATH, WORK: work }, encoding: 'utf8', timeout: 20_000 })
    let helm = ''
    try { helm = readFileSync(join(work, 'helm.log'), 'utf8') } catch { /* no Helm command ran */ }
    return { status: stdout.trim(), stderr, rolledBack: helm.includes('rollback') }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

describe('remote leaf rotation runbook', { timeout: 30_000 }, () => {
  it('contains only complete code blocks', () => {
    expect(blocks.length).toBeGreaterThan(10)
    expect(runbook.match(/^```/gm)).toHaveLength((blocks.length + snippets.length) * 2)
  })

  it.each(blocks.map((block, index) => [index + 1, block]))('block %i passes bash -n', (_, block) => {
    const { status, stderr } = spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' })
    expect(stderr).toBe('')
    expect(status).toBe(0)
  })

  it('calls every operation with exactly its flags', () => {
    const script = blocks.join('\n').replaceAll('\\\n', ' ')
    const arrays = Object.fromEntries(['ID', 'PIN'].map(name => [name, new RegExp(`^${name}=\\((.*)\\)$`, 'm').exec(script)[1]]))
    const expand = text => text.replaceAll(/"\$\{(ID|PIN)\[@\]\}"/g, (_, name) => expand(arrays[name]))
    const calls = [...script.replaceAll(/declare -f .*/g, '').matchAll(/\brow ([a-z-]+) ([^|;\n]*)/g)].map(([, operation, rest]) => [operation, flagsIn(expand(rest)).sort()])
    expect(new Set(calls.map(([operation]) => operation))).toEqual(new Set(Object.keys(OPERATIONS)))
    for (const [operation, flags] of calls) expect([operation, flags]).toEqual([operation, [...OPERATIONS[operation]].sort()])
  })

  it('evaluates the catalogue check on what the Console really returns', async ({ onTestFinished }) => {
    const names = ['ok-mgmt', 'ok-shared', 'ok-infra']
    const collect = async (observedAt, change = {}) => {
      const cluster = name => ({ id: `cluster-${name}`, name, evidenceId: `ev-${name}`, capabilities: [], ...(name === 'ok-mgmt' ? change.cluster : {}) })
      const clusters = [...names.map(cluster), ...(change.extra ?? [])]
      const fetch = async (path) => {
        const id = /\/evidence\/(.+)$/.exec(path)?.[1]
        if (id && id === change.unavailable) return { ok: false, status: 503 }
        const name = clusters.find(item => item.evidenceId === id)?.name
        const body = id ? successResponse('EvidenceReference', evidenceProjection({ id, clusterId: `cluster-${name}`, observedAt, ...change.evidence }),
          { observedAt, freshness: change.freshness ?? 'Current' }) : successResponse('ClusterList', clusterListProjection({ clusters }), {})
        return { ok: true, json: async () => JSON.parse(JSON.stringify(body)) }
      }
      let copied
      const AsyncFunction = (async () => {}).constructor
      await new AsyncFunction('fetch', 'copy', snippets[0])(fetch, (text) => { copied = text })
      return copied
    }
    const work = mkdtempSync(join(tmpdir(), 'runbook-'))
    onTestFinished(() => rmSync(work, { recursive: true, force: true }))
    const catalogueChecks = blocks.find(block => block.startsWith('catalogue() {'))
    const check = async (after) => {
      writeFileSync(join(work, 'catalogue-before.json'), await collect('2027-01-08T10:00:00.123Z'))
      writeFileSync(join(work, 'after.json'), after)
      return spawnSync('bash', ['-c', `set -Eeuo pipefail\n${catalogueChecks}\nunchanged "$WORK/after.json" 2027-01-08T10:05:00Z\necho passed`],
        { env: { PATH: process.env.PATH, WORK: work, CLUSTER: 'ok-mgmt' }, encoding: 'utf8' }).stdout.endsWith('passed\n')
    }
    const later = '2027-01-08T10:06:00.456Z'
    expect(await check(await collect(later))).toBe(true)
    expect(await check(await collect('2027-01-08T10:04:59.000Z'))).toBe(false)
    expect(await check(await collect(later, { freshness: 'Stale' }))).toBe(false)
    expect(await check(await collect(later, { cluster: { evidenceId: 'ev-other' } }))).toBe(false)
    expect(await check(await collect(later, { cluster: { id: 'cluster-other' } }))).toBe(false)
    expect(await check(await collect(later, { cluster: { name: 'renamed' } }))).toBe(false)
    expect(await check(await collect(later, { unavailable: 'ev-ok-mgmt' }))).toBe(false)
    const unrelated = { extra: [{ id: 'cluster-two', name: 'two', evidenceId: 'ev-two', capabilities: [] }], unavailable: 'ev-two' }
    expect(await check(await collect(later, unrelated))).toBe(true)
    expect(await check(await collect(later, { extra: [{ id: 'cluster-two', name: 'ok-mgmt', evidenceId: 'ev-two', capabilities: [] }] }))).toBe(false)
  })

  it('deregisters only the recorded intent, through the real endpoint', async () => {
    const [intent, token] = ['c3b45aab-0000-4000-8000-000000000003', 'csrf-token-value']
    const request = blocks.find(block => block.includes('{method: "Outbound"')).replace('save_state', '')
    const { stdout } = spawnSync('bash', ['-c', request], { env: { PATH: process.env.PATH, INTENT: intent, CLUSTER: 'ok-ai', ENVIRONMENT: 'management' }, encoding: 'utf8' })
    const revoked = []
    const outbound = { environmentId: 'management', tenantId: 'platform', url: new URL('https://receiver.example.test') }
    const context = { subject: { method: 'Local', subjectId: 'operator' }, scope: { environmentId: 'management', tenantIds: ['platform'] }, csrfDigest: digestSessionValue(token) }
    const active = { intent }
    const http = createEnrollmentHttp({ settings: { routes: new Map(), outbound, chart: {} }, localAuth: true, installer: '', origin: 'https://console.example.test',
      store: { revoke: async (fields, outboundOnly) => { if (fields.intent !== active.intent) return false; revoked.push([fields, outboundOnly]); return true } },
      authorize: async () => ({ decision: { allowed: true }, context }), readCatalogue: async () => ({ clusters: [] }) })
    const fetch = async (pathname, { method, headers, body }) => {
      let answer
      try {
        await http({ request: { method, headers: { origin: 'https://console.example.test', 'x-csrf-token': headers['X-CSRF-Token'] } }, response: {}, pathname,
          readJson: async () => JSON.parse(body), send: (status, value) => { answer = [status, value] } })
      } catch (error) { answer = [error.status, {}] }
      return { status: answer[0], text: async () => JSON.stringify(answer[1]) }
    }
    const AsyncFunction = (async () => {}).constructor
    const deregister = cookie => new AsyncFunction('fetch', 'prompt', 'document', `return ${snippets[1]}`)(fetch, () => stdout, { cookie })
    const cookie = `other=1; __Host-ok_console_csrf=${token}`
    expect(ENROLLMENT_PATH).toBe('/api/console/v0/enrollment')
    expect(await deregister('other=1')).toMatch(/^403 /)
    expect(await deregister(cookie)).toBe('200 {"revoked":true}')
    expect(revoked).toEqual([[expect.objectContaining({ routeId: 'ok-ai', environmentId: 'management', tenantId: 'platform', intent }), true]])
    active.intent = 'c3b45aab-0000-4000-8000-000000000004'
    expect(await deregister(cookie)).toMatch(/^404 /)
    expect(revoked).toHaveLength(1)
  })

  it.each([
    ['absent', 'absent secret-new', '', '0'],
    ['absent: the Secret exists', 'absent secret-new', 'FOUND=secret/secret-new', '1'],
    ['absent: the lookup fails', 'absent secret-new', "KT_FAILS='get secret'", '1'],
    ['served', 'served leaf-new', '', '0'],
    ['served: another leaf', 'served leaf-old', '', '1'],
    ['served: no handshake after an earlier good one', 'served leaf-new', 'served leaf-new; SERVED=', '1'],
    ['at_baseline', 'at_baseline', BASELINE, '0'],
    ['at_baseline: a later revision', 'at_baseline', `${BASELINE}; MANIFEST=new`, '1'],
    ['at_baseline: an unfinished revision', 'at_baseline', `${BASELINE}; HISTORY="\${HISTORY/deployed/pending-upgrade}"`, '1'],
    ['at_baseline: the manifest cannot be read', 'at_baseline', `${BASELINE}; cp "$WORK/manifest-before.yaml" "$WORK/manifest-now.yaml"; HT_FAILS='get manifest'`, '1'],
    ['at_baseline: the Deployment was edited', 'at_baseline', `${BASELINE}; LIVE_SECRET=other`, '1'],
    ['at_baseline: another image', 'at_baseline', `${BASELINE}; LIVE_IMAGE=other`, '1'],
    ['observed: at once', 'observed new leaf-new none', 'DEADLINE=9999999999; answer() { row_json activated 2; }', '0'],
    ['observed: after waiting and a failed lookup', 'observed new leaf-new none',
      'DEADLINE=9999999999; answer() { case $1 in 1) row_json bound null ;; 2) return 1 ;; *) row_json activated 2 ;; esac; }', '0'],
    ['observed: only the last known observation', 'observed new leaf-new 2', 'DEADLINE=$(($(date +%s) + 2)); answer() { row_json activated 2; }', '1'],
    ['observed: after the deadline', 'observed new leaf-new none', 'DEADLINE=1; answer() { row_json activated 2; }', '1'],
    ['observed: lookups keep failing', 'observed new leaf-new none', 'DEADLINE=$(($(date +%s) + 2)); answer() { return 1; }', '1'],
    ['observed: another intent', 'observed other leaf-new none', 'DEADLINE=9999999999; answer() { row_json bound null; }', '1'],
    ['observed: another leaf', 'observed new leaf-old none', 'DEADLINE=9999999999; answer() { row_json bound null; }', '1'],
    ['observed: another cluster', 'observed new leaf-new none', 'DEADLINE=9999999999 EXPECTED_UID=other; answer() { row_json bound null; }', '1'],
    ['observed: deregistered', 'observed new leaf-new none', 'DEADLINE=9999999999; answer() { row_json revoked null; }', '1'],
  ])('%s', (_, command, setup, status) => {
    const answer = `row_json() { printf '{"phase":"%s","intent":"new","peer":"leaf-new","uid":"uid","observedAt":%s}' "$1" "\${2/2/\\"2\\"}"; }`
    expect(call(command, `${answer}\n${setup}`)).toMatchObject({ status })
  })

  it.each([
    ['this rotation\'s revision', '', '0', true],
    ['a failed revision of this rotation', 'HISTORY="\${HISTORY/deployed/failed}"', '0', true],
    ['nothing when Helm is at the baseline', BASELINE, '0', false],
    ['nothing after foreign values', `VALUES6='{"image":"image@2","tls":{"existingSecret":"secret-new"}}'`, '1', false],
    ['nothing after a foreign Secret', `VALUES6='{"image":"image@1","tls":{"existingSecret":"secret-foreign"}}'`, '1', false],
    ['nothing after a foreign chart', `HISTORY="[$BASE,\${OURS/observer-1/observer-2}]"`, '1', false],
    ['nothing when the baseline revision is gone', 'HISTORY="[$OURS]"', '1', false],
    ['nothing when the history cannot be read', 'HT_FAILS=history', '1', false],
    ['nothing when a revision cannot be read', `cp "$WORK/values-before.json" "$WORK/values-now.json"; HT_FAILS='get values'`, '1', false],
    ['nothing after an edit of the live Secret name', 'LIVE_SECRET=secret-foreign', '1', false],
    ['nothing after an edit of the live image', 'LIVE_IMAGE=other', '1', false],
    ['nothing when the old Secret holds another leaf', 'OLD_LEAF=leaf-foreign', '1', false],
    ['nothing when the old Secret is gone', 'OLD_LEAF=', '1', false],
    ['nothing when the old leaf has expired', 'OLD_LEAF=leaf-expired OLD_FP=leaf-expired; echo leaf-expired > "$WORK/old.crt"', '1', false],
    ['and reports a failed Helm rollback', 'HT_FAILS=rollback', '1', true],
    ['and reports a result that is not the baseline', 'ROLLED_BACK=something', '1', true],
  ])('helm_back rolls back %s', (_, setup, status, rolledBack) => {
    expect(call('helm_back', setup)).toMatchObject({ status, rolledBack })
  })

  it('saves the state before every write, after the last new variable', () => {
    const writes = /^\s*(?:row (?:capture|pin-|restore-outbound)|kt .* create |ht "\$\{UPGRADE\[@\]\}" --wait|ht rollback)/
    let checked = 0
    for (const block of blocks) {
      const lines = functions.reduce((rest, { text }) => rest.replace(text, ''), block).split('\n')
      lines.forEach((line, index) => {
        if (!writes.test(line)) return
        checked += 1
        const before = lines.slice(0, index)
        expect(before.lastIndexOf('save_state'), line).toBeGreaterThan(before.findLastIndex(item => /^(?!UPGRADE)[A-Z_]+=/.test(item)))
      })
    }
    expect(checked).toBe(6)
    expect(functions.filter(({ name }) => /^restore_/.test(name)).every(({ text }) => text.includes('{ save_state; row '))).toBe(true)
  })

  it('saves every function and every variable that a later block needs', () => {
    const [, saved] = /declare -p ([\s\S]*?) 2>/.exec(runbook)
    const [, definitions] = /declare -f ([\s\S]*?) \|\|/.exec(runbook)
    const words = text => text.replaceAll('\\\n', ' ').trim().split(/\s+/)
    expect(words(definitions).sort()).toEqual(functions.map(({ name }) => name).sort())
    const assigned = new Set([...blocks.join('\n').matchAll(/^(?:: "\$\{)?([A-Z][A-Z0-9_]*)(?==|:[=?])/gm)].map(match => match[1]))
    for (const used of ['PRIMARY', 'SUFFIX', 'PGUSER', 'KUBECONFIG']) assigned.delete(used)
    expect([...assigned].filter(name => !words(saved).includes(name))).toEqual([])
  })

  it('keeps the previous state when a save cannot be written', ({ onTestFinished }) => {
    const work = mkdtempSync(join(tmpdir(), 'runbook-'))
    onTestFinished(() => rmSync(work, { recursive: true, force: true }))
    const { text } = functions.find(({ name }) => name === 'save_state')
    const save = value => spawnSync('bash', ['-c', `set -Eeuo pipefail\n${text}\nROUTE=${value}\nsave_state`], { env: { PATH: process.env.PATH, WORK: work }, encoding: 'utf8' }).status
    expect(save('first')).toBe(0)
    mkdirSync(join(work, 'state.tmp'))
    expect(save('second')).not.toBe(0)
    expect(readFileSync(join(work, 'state.sh'), 'utf8')).toContain('ROUTE="first"')
  })

  it('saves the shell state on a failed check and resumes with it', ({ onTestFinished }) => {
    const work = mkdtempSync(join(tmpdir(), 'runbook-'))
    onTestFinished(() => rmSync(work, { recursive: true, force: true }))
    const save = /^save_state\(\) \{\n[\s\S]*?^\}\n/m.exec(runbook)[0]
    const resume = blocks.find(block => block.includes('. "$WORK/state.sh"'))
    const bash = script => spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, WORK: work }, encoding: 'utf8' })
    const first = bash(`set -Eeuo pipefail\n${save}\ntrap save_state EXIT\nID=(--route 'a b')\nCAPTURE_SHA=abc\nrow() { printf '<%s>' "$@"; }\nPGPASSWORD=marker\nfalse\necho continued`)
    expect([first.status, first.stdout]).toEqual([1, ''])
    expect(readFileSync(join(work, 'state.sh'), 'utf8')).not.toContain('marker')
    expect(bash(`${resume}\nrow "\${ID[@]}" "$CAPTURE_SHA"`)).toMatchObject({ status: 0, stdout: '<--route><a b><abc>' })
  })
})
