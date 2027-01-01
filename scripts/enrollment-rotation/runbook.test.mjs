// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { successResponse } from '../../bff/contract.mjs'
import { createEnrollmentHttp } from '../../bff/enrollment/http.mjs'
import { ENROLLMENT_PATH } from '../../bff/enrollment/settings.mjs'
import { clusterListProjection, evidenceProjection } from '../../bff/presentation.mjs'
import { digestSessionValue } from '../../bff/security/session.mjs'
import { OPERATIONS } from './enrollment-row.mjs'

// Let Vitest service worker RPC between cases that run synchronous shell commands.
afterEach(() => setImmediate())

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
    *"get secret $NEW_SECRET"*) printf '%s' "\${NEW_LEAF-leaf-new}" | base64 ;;
  esac
}
ht() {
  echo "$1" >> "$WORK/helm.log"
  case "$*" in
    *"\${HT_FAILS:-nothing fails}"*) return 1 ;;
    history*) printf '%s' "$HISTORY" ;;
    'get manifest'*'--revision 6') printf '%s\n' "$MANIFEST6" ;;
    'get manifest'*) printf '%s\n' "$MANIFEST" ;;
    upgrade*--dry-run=server*) [[ "$*" == *--hide-secret* ]] && printf '{"manifest":"%s"}' "\${RENDERED:-$*}" ;;
    upgrade*) HISTORY="[$BASE,$OURS]"; [ -z "\${UPGRADE_FAILS:-}" ] || return 1; LIVE_SECRET=$NEW_SECRET ;;
    rollback*) HISTORY="[$BASE,$OURS,$ROLLBACK]" MANIFEST=\${ROLLED_BACK:-baseline} LIVE_SECRET=$OLD_SECRET ;;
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
save_state() { printf '%s' "\${ROLLBACK_PHASE:-}" > "$WORK/saved-phase"; }
row() { echo "$1" >> "$WORK/row.log"; [ "$1" = inspect ] || return 0; inspections=$(($(cat "$WORK/inspections" 2>/dev/null || echo 0) + 1)); echo "$inspections" > "$WORK/inspections"; answer "$inspections"; }
sleep() { :; }
NS=ns OBS=observer REV=5 OLD_SECRET=secret-old NEW_SECRET=secret-new IMAGE=image@1 OLD_FP=leaf-old INTENT=old NEW_INTENT=new EXPECTED_UID=uid CLUSTER=c OPERATOR=me CAPTURE_SHA=x UPGRADE=(upgrade) ID=() HOST=host
BASE='{"revision":5,"status":"superseded"}' OURS='{"revision":6,"status":"deployed"}' ROLLBACK='{"revision":7,"status":"deployed"}'
HISTORY="[$BASE,$OURS]" MANIFEST=baseline MANIFEST6=new LIVE_SECRET=$NEW_SECRET SERVED=leaf-new
echo '{"image":"image@1","tls":{"existingSecret":"secret-old"}}' > "$WORK/values-before.json"
echo baseline > "$WORK/manifest-before.yaml"
echo new > "$WORK/manifest-expected.yaml"
echo leaf-old > "$WORK/old.crt"
`
const BASELINE = `HISTORY='[{"revision":5,"status":"deployed"}]' LIVE_SECRET=$OLD_SECRET`
const inspected = (phase, intent, peer, uid = 'uid', times = {}) => JSON.stringify({ phase, intent, peer, uid, activatedAt: null, observedAt: null, ...times })
const ROLLBACK_ROW = (...row) => `echo '${inspected(...row)}' > "$WORK/inspect-rollback.json"`

// Runs Bash over the model; `logged` tells which Helm and database commands ran.
const run = (script, setup = '') => {
  const work = mkdtempSync(join(tmpdir(), 'runbook-'))
  try {
    const own = functions.filter(({ name }) => !['kt', 'ht', 'kc', 'row', 'save_state'].includes(name)).map(({ text }) => text).join('\n')
    const { status, stdout, stderr } = spawnSync('bash', ['-c', `set -Eeuo pipefail\n${own}\n${MODEL}\n${setup}\n${script}`],
      { env: { PATH: process.env.PATH, WORK: work }, encoding: 'utf8', timeout: 20_000 })
    const read = (name) => { try { return readFileSync(join(work, name), 'utf8') } catch { return '' } }
    const helm = read('helm.log')
    return { exit: status, status: stdout.trim(), stderr, rolledBack: helm.includes('rollback'), restored: read('row.log').includes('restore-outbound'),
      pinned: read('row.log').includes('pin-'), restoredFrom: read('row.args'), savedPhase: read('saved-phase') }
  } finally { rmSync(work, { recursive: true, force: true }) }
}
// One call as a condition, where Bash ignores `set -e`.
const call = (command, setup) => run(`if ${command} > /dev/null; then echo 0; else echo "$?"; fi`, setup)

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
    expect(new Set(calls.map(([operation]) => operation))).toEqual(new Set(Object.keys(OPERATIONS).filter(operation => !['repin-plan', 'outbound-repin'].includes(operation))))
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
    ['at_baseline: a foreign revision with the same manifest', 'at_baseline', `${BASELINE}; HISTORY="[$BASE,$OURS]" MANIFEST6=baseline`, '1'],
    ['at_baseline: the rollback of our revision', 'at_baseline', 'HISTORY="[$BASE,$OURS,$ROLLBACK]" LIVE_SECRET=$OLD_SECRET', '0'],
    ['at_baseline: the manifest cannot be read', 'at_baseline', `${BASELINE}; cp "$WORK/manifest-before.yaml" "$WORK/manifest-now.yaml"; HT_FAILS='get manifest'`, '1'],
    ['at_baseline: the Deployment was edited', 'at_baseline', `${BASELINE}; LIVE_SECRET=other`, '1'],
    ['at_baseline: another image', 'at_baseline', `${BASELINE}; LIVE_IMAGE=other`, '1'],
    ['at_baseline: a rollback of a foreign revision', 'at_baseline', 'HISTORY="[$BASE,$OURS,$ROLLBACK]" MANIFEST6=foreign LIVE_SECRET=$OLD_SECRET', '1'],
    ['helm_ours', 'helm_ours', '', '0'],
    ['helm_ours: a foreign revision', 'helm_ours', 'MANIFEST6=foreign', '1'],
    ['helm_ours: no expected manifest was saved', 'helm_ours', 'rm "$WORK/manifest-expected.yaml"', '1'],
    ['helm_ours: an empty expected manifest', 'helm_ours', ': > "$WORK/manifest-expected.yaml"; MANIFEST6=', '1'],
    ['helm_ours: the revision cannot be read', 'helm_ours', `echo new > "$WORK/manifest-ours.yaml"; HT_FAILS='get manifest'`, '1'],
  ])('%s', (_, command, setup, status) => {
    expect(call(command, setup)).toMatchObject({ status })
  })

  it.each([
    ['this rotation\'s revision', '', '0', true],
    ['a failed revision of this rotation', 'HISTORY="\${HISTORY/deployed/failed}" LIVE_SECRET=$OLD_SECRET', '0', true],
    ['nothing when Helm is at the baseline', BASELINE, '0', false],
    ['nothing after its own finished rollback', 'HISTORY="[$BASE,$OURS,$ROLLBACK]" LIVE_SECRET=$OLD_SECRET', '0', false],
    ['nothing after a foreign upgrade with the same chart and values', 'HISTORY="[$BASE,$OURS,$ROLLBACK]"', '1', false],
    ['nothing after a foreign upgrade that took our revision number', 'MANIFEST6=foreign', '1', false],
    ['nothing when no expected manifest was saved', 'rm "$WORK/manifest-expected.yaml"', '1', false],
    ['nothing when the history cannot be read', 'HT_FAILS=history', '1', false],
    ['nothing when the manifest cannot be read', `echo new > "$WORK/manifest-ours.yaml"; HT_FAILS='get manifest'`, '1', false],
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

  const START = '2027-01-08T10:00:00Z', DEADLINE = '2027-01-08T10:10:00Z', SEED = '2027-01-08T09:59:00.5+00:00'
  const active = (activatedAt, observedAt) => inspected('activated', 'new', 'leaf-new', 'uid', { activatedAt, observedAt })
  const healthy = active('2027-01-08T10:05:00.123456+00:00', '2027-01-08T10:05:00.1+00:00')
  const bound = inspected('bound', 'new', 'leaf-new')
  it.each([
    ['healthy at once', '10:06:00', [healthy], '0'],
    ['healthy after a late resume', '18:00:00', [healthy], '0'],
    ['healthy with times in another zone', '18:00:00', [active('2027-01-08T11:05:00+01:00', '2027-01-08T11:05:00+01:00')], '0'],
    ['healthy after waiting and a failed lookup', '10:06:00', [bound, '', healthy], '0'],
    ['still waiting for the installer', '10:06:00', [inspected('pending', 'new', 'none', 'none'), healthy], '0'],
    ['bound but not activated in time', '18:00:00', [bound], '1'],
    ['pending after the deadline', '18:00:00', [inspected('pending', 'new', 'none', 'none')], '1'],
    ['activated after the deadline', '18:00:00', [active('2027-01-08T10:11:00+00:00', '2027-01-08T10:12:00+00:00')], '2'],
    ['activated, but only the seeded observation', '18:00:00', [active(SEED, SEED)], '2'],
    ['activated without an observation', '18:00:00', [active('2027-01-08T10:05:00+00:00', null)], '2'],
    ['a failed lookup after the deadline', '18:00:00', [''], '2'],
    ['another intent', '10:06:00', [inspected('bound', 'third', 'leaf-new')], '2'],
    ['another leaf', '10:06:00', [inspected('bound', 'new', 'leaf-third')], '2'],
    ['another cluster', '10:06:00', [inspected('bound', 'new', 'leaf-new', 'third')], '2'],
    ['deregistered', '10:06:00', [inspected('revoked', 'new', 'leaf-new')], '2'],
  ].flatMap(([name, ...rest]) => [[`${name} (workstation early)`, '01:00:00', ...rest], [`${name} (workstation late)`, '23:00:00', ...rest]]))('observed: %s', (_, wrong, time, rows, status) => {
    const answers = rows.map((row, index) => `${index + 1 === rows.length ? '*' : index + 1}) ${row ? `echo '${row}'` : 'return 1'} ;;`).join(' ')
    const at = clock => `command date -u -d 2027-01-08T${clock}Z +%s`
    // The workstation clock is hours off. It counts only while the database does not answer.
    const local = rows.includes('') ? time : wrong
    const setup = `answer() { case $1 in ${answers} esac | jq -c --argjson clock "$(${at(time)})" '.databaseEpoch = $clock'; }
      date() { if [ "$*" = +%s ]; then ${at(local)}; else command date "$@"; fi; }`
    const result = call(`{ result=0; ROLLBACK_PHASE=stale; observed new leaf-new ${START} "$(epoch ${DEADLINE})" || result=$?; save_state; (exit $result); }`, setup)
    expect(result).toMatchObject({ status, savedPhase: status === '1' ? JSON.parse(rows.at(-1)).phase : '' })
  })

  const RESTORED = `row() { echo "$1" >> "$WORK/row.log"; echo "$*" > "$WORK/row.args"; echo '{"recoveryIntent":"recovery"}'; }`
  const restore = blocks.find(block => block.includes('row restore-outbound'))
  it.each([
    ['the old enrollment', ['revoked', 'old', 'leaf-old'], '', true],
    ['a pending replacement', ['pending', 'new', 'none', 'none'], '', true],
    ['a pending replacement that kept its cluster', ['pending', 'new', 'none'], '', true],
    ['a bound replacement', ['bound', 'new', 'leaf-new'], '', true],
    ['an activated replacement', ['activated', 'new', 'leaf-new'], '', true],
    ['a deregistered replacement', ['revoked', 'new', 'leaf-new'], '', true],
    ['a replacement deregistered while pending', ['revoked', 'new', 'none', 'none'], '', true],
    ['the old enrollment before a replacement exists', ['revoked', 'old', 'leaf-old'], `${BASELINE}; unset NEW_INTENT NEW_SECRET`, true],
    ['not a third intent', ['bound', 'third', 'leaf-new'], '', false],
    ['not a third intent without a binding', ['pending', 'third', 'none', 'none'], '', false],
    ['not a third intent before a replacement exists', ['pending', 'third', 'none', 'none'], `${BASELINE}; unset NEW_INTENT NEW_SECRET`, false],
    ['not a replacement with a third leaf', ['activated', 'new', 'leaf-third'], '', false],
    ['not a replacement on another cluster', ['bound', 'new', 'leaf-new', 'third'], '', false],
    ['not a pending replacement for another cluster', ['pending', 'new', 'none', 'third'], '', false],
    ['not a bound replacement without its Secret', ['bound', 'new', 'leaf-new'], 'NEW_LEAF=', false],
    ['not a bound replacement when its Secret cannot be read', ['bound', 'new', 'leaf-new'], `KT_FAILS='get secret secret-new'`, false],
    ['not the old enrollment while it is active', ['activated', 'old', 'leaf-old'], '', false],
    ['not the old intent with another leaf', ['revoked', 'old', 'leaf-third'], '', false],
    ['not the old intent on another cluster', ['revoked', 'old', 'leaf-old', 'third'], '', false],
    ['nothing after a foreign Helm upgrade', ['bound', 'new', 'leaf-new'], 'MANIFEST6=foreign', false],
  ])('rollback D restores %s', (_, row, setup, restored) => {
    const result = run(restore, `ROLLBACK_PHASE=${row[0]}\n${setup}\n${ROLLBACK_ROW(...row)}\n${RESTORED}`)
    expect(result).toMatchObject({ restored, exit: restored ? 0 : 1 })
  })

  it('rollback D restores only from the phase that allowed it', () => {
    const activated = ROLLBACK_ROW('activated', 'new', 'leaf-new')
    expect(run(restore, `ROLLBACK_PHASE=bound\n${activated}\n${RESTORED}`)).toMatchObject({ restored: false, exit: 1, stderr: expect.stringContaining('run observed again') })
    expect(run(restore, `${activated}\n${RESTORED}`)).toMatchObject({ restored: false })
    expect(run(restore, `ROLLBACK_PHASE=bound\n${ROLLBACK_ROW('bound', 'new', 'leaf-new')}\n${RESTORED}`).restoredFrom).toContain('--phase bound ')
    expect(restore).toContain('--phase "$ROLLBACK_PHASE"')
  })

  it.each([
    ['restore_overlap', '', '0', true],
    ['restore_overlap', 'MANIFEST6=foreign', '1', false],
    ['restore_overlap', 'save_state() { return 1; }', '1', false],
    ['restore_old_pin', BASELINE, '0', true],
    ['restore_old_pin', `${BASELINE}; save_state() { return 1; }`, '1', false],
    ['restore_old_pin', '', '1', false],
  ])('%s changes the pin only in a safe Helm state (%s)', (command, setup, status, pinned) => {
    expect(call(command, `PIN=(); ${setup}`)).toMatchObject({ status, pinned })
  })

  it('saves the expected manifest before each upgrade and requires it afterwards', () => {
    const preview = blocks.find(block => block.includes('UPGRADE=(upgrade')).split('\n').filter(line => /^(UPGRADE=|ht )/.test(line)).join('\n')
    const read = 'cat "$WORK/manifest-expected.yaml"'
    expect(run(`${preview}\n${read}`, 'rm "$WORK/manifest-expected.yaml"; CHART=chart').status).toMatch(/^upgrade observer chart -n ns --reuse-values --set-string tls\.existingSecret=secret-new --dry-run=server /)
    expect(run(preview, 'CHART=chart; HT_FAILS=dry-run').exit).not.toBe(0)
    const plan = blocks.find(block => block.includes('render "$WORK/values-plan.json"'))
    expect(plan.trimEnd().split('\n').at(-1)).toBe('render "$WORK/values-plan.json" "$NEW_SECRET" > "$WORK/manifest-expected.yaml"')
    expect(run('render values.json secret-new', 'CHART=chart').status).toMatch(/^upgrade observer chart -n ns --values values\.json --set-string tls\.existingSecret=secret-new --dry-run=server /)
    const early = blocks.find(block => block.includes('render "$WORK/values-live.json"')).split('\n').find(line => line.startsWith('render '))
    expect(run(early, 'CHART=chart RENDERED=baseline').exit).toBe(0)
    expect(run(early, 'CHART=chart RENDERED=other').exit).not.toBe(0)

    expect(call('helm_ours', 'rm "$WORK/manifest-expected.yaml"').stderr).toContain('stop: no expected manifest was saved')
    const upgrade = blocks.find(block => block.includes('ht "${UPGRADE[@]}" --wait'))
    expect(run(upgrade, BASELINE)).toMatchObject({ exit: 0 })
    expect(run(upgrade, `${BASELINE}; MANIFEST6=foreign`)).toMatchObject({ exit: 1, stderr: expect.stringContaining('not from this rotation') })
    expect(run(upgrade, `${BASELINE}; UPGRADE_FAILS=1`)).toMatchObject({ exit: 1 })
    expect(blocks.find(block => block.includes('observed "$NEW_INTENT"'))).toMatch(/^helm_ours$/m)
  })

  it('compares values without the Secret name and without nulls', () => {
    expect(JSON.parse(run(`echo '{"b":null,"a":1,"tls":{"existingSecret":"x","clientIdentity":"y"}}' | plain`).status)).toEqual({ a: 1, tls: { clientIdentity: 'y' } })
  })

  it('takes the freshness cutoff of the switch only after the new leaf is served', () => {
    const block = blocks.find(item => /^T_SWITCH=/m.test(item))
    expect(runbook.match(/\bT_SWITCH=/g)).toHaveLength(1)
    expect(run(`${block}\necho "$T_SWITCH"`, 'NEW_FP=leaf-new').status).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(run(`trap 'echo "cutoff:\${T_SWITCH:-none}"' EXIT\n${block}`, 'NEW_FP=leaf-new SERVED=leaf-old')).toMatchObject({ exit: 1, status: 'cutoff:none' })
  })

  it('prepares the installation before the installer runs, and ends temporary access with the window', () => {
    const at = (text) => { expect(runbook.split(text), text).toHaveLength(2); return runbook.indexOf(text) }
    expect(at(': "${T_INSTALL:=')).toBeLessThan(at('run the copied install command'))
    expect(at('run the copied install command')).toBeLessThan(at('observed "$NEW_INTENT" "$NEW_FP" "$T_INSTALL"'))
    const paragraph = runbook.split('\n\n').find(text => text.startsWith('**At the end of the window**'))
    expect(paragraph).toMatch(/stop both port-forwards and have any access revoked/)
    expect(runbook.split('\n\n').find(text => text.includes('until the old leaf has expired'))).not.toMatch(/port-forward|revoked/)
  })

  it('takes the deadline from the intent and never from the time of a resume', () => {
    expect([...runbook.matchAll(/^(.*\bDEADLINE[:=].*)$/gm)].map(match => match[1])).toEqual([`DEADLINE=$(epoch "$(jq -er '.expiresAt' "$WORK/inspect-pending.json")")`])
    expect([...runbook.matchAll(/^.*RECOVERY_DEADLINE[:=].*$/gm)].map(match => match[0])).toEqual([
      `test -n "\${RECOVERY_DEADLINE:-}" || RECOVERY_DEADLINE=$(row inspect "\${ID[@]}" | jq -er '.databaseEpoch + 300')`])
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
    expect(functions.filter(({ name }) => /^restore_/.test(name)).every(({ text }) => / \|\| return 1; save_state \|\| return 1; row /.test(text))).toBe(true)
  })

  it('saves every function and every variable that a later block needs', () => {
    const [, saved] = /declare -p ([\s\S]*?) 2>/.exec(runbook)
    const [, definitions] = /declare -f ([\s\S]*?) \|\|/.exec(runbook)
    const words = text => text.replaceAll('\\\n', ' ').trim().split(/\s+/)
    expect(words(definitions).sort()).toEqual(functions.map(({ name }) => name).sort())
    const assigned = new Set([...blocks.join('\n').matchAll(/^(?:: "\$\{)?([A-Z][A-Z0-9_]*)(?==|:[=?])/gm)].map(match => match[1]))
    for (const used of ['PRIMARY', 'SUFFIX', 'PGUSER', 'KUBECONFIG']) assigned.delete(used)
    assigned.add('ROLLBACK_PHASE')   // set by `observed`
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

const outboundHelper = new URL('./outbound-producer.sh', import.meta.url)
const outboundRunbook = readFileSync(new URL('../../docs/operations/outbound-producer-rotation.md', import.meta.url), 'utf8')

const OUTBOUND_MODEL = `
REV=5 VERSION=0.9.0 CHART=chart.tgz CHART_NAME=producer OBS=observer NS=observations IMAGE=producer@sha256:012345
CLUSTER=target EXPECTED_UID=expected INTENT=original ENVIRONMENT=env TENANT=tenant ROUTE=route
OPERATOR=operator CHANGE=CHANGE-123
OLD_SECRET=secret-old NEW_SECRET=secret-new OLD_UID=uid-old
ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
export OLD_SECRET NEW_SECRET IMAGE
printf 'uid-new\n' > "$WORK/new-secret-uid"
BASELINE='{"revision":5,"chart":"producer-0.9.0","status":"deployed"}'
ORIGINAL='{"revision":5,"chart":"producer-0.9.0","status":"superseded"}'
CURRENT='{"revision":6,"chart":"producer-0.9.0","status":"deployed"}'
FAILED='{"revision":6,"chart":"producer-0.9.0","status":"failed"}'
RESTORED='{"revision":7,"chart":"producer-0.9.0","status":"deployed","description":"Rollback to 5"}'
printf '[%s]\n' "$BASELINE" > "$WORK/history"
printf '%s\n' "$OLD_SECRET" > "$WORK/mounted"
printf 'old\n' > "$WORK/pin"
printf '2027-01-01T00:00:00.123456+00:00\n' > "$WORK/observed"
append_log() { printf '%s\n' "$*" >> "$WORK/log"; }
ht() {
  case "$1 $2" in
    'history observer') cat "$WORK/history" ;;
    'get manifest')
      case "\${!#}" in
        5|7|8) cat "$WORK/manifest-before.yaml" ;;
        6) { cat "$WORK/\${REVISION6:-preview.yaml}"; printf '\n'; } ;;
        *) return 1 ;;
      esac ;;
    'upgrade observer')
      if [[ "$*" == *--dry-run=server* ]]; then
        jq -Rs '{manifest: .}' "$WORK/preview.yaml"
      else
        append_log upgrade
        [[ "\${FAIL_ROLLOUT:-}" != no-revision ]] || return 1
        printf '%s\n' "$NEW_SECRET" > "$WORK/mounted"
        case "\${FAIL_ROLLOUT:-}" in
          failed) printf '[%s,%s]\n' "$BASELINE" "$FAILED" > "$WORK/history"; return 1 ;;
          pending) jq -cn --argjson original "$BASELINE" --argjson failed "$FAILED" '[$original,($failed + {description:"Preparing upgrade",status:"pending-upgrade"})]' > "$WORK/history"; return 1 ;;
        esac
        jq -cn --argjson original "$ORIGINAL" --argjson current "$CURRENT" '[$original,($current + {description:"Upgrade complete"})]' > "$WORK/history"
      fi ;;
    'rollback observer')
      append_log rollback
      local history status=\${FAIL_ROLLBACK:-deployed}
      [[ "$status" != no-revision ]] || return 1
      history=$(<"$WORK/history")
      jq -cn --argjson history "$history" --argjson template "$RESTORED" --arg status "$status" \
        '$history + [($template + {revision:($history[-1].revision + 1),status:$status} | if $status == "failed" then
          .description="Release \\"observer\\" failed: context deadline exceeded" else . end)]' > "$WORK/history"
      if [[ "\${KEEP_MOUNT:-}" != yes ]]; then printf '%s\n' "$OLD_SECRET" > "$WORK/mounted"; fi
      [[ "$status" == deployed ]] ;;
    'show chart') printf 'name: %s\nversion: %s\n' "\${FIXTURE_CHART_NAME:-$CHART_NAME}" "\${FIXTURE_VERSION:-$VERSION}" ;;
    *) return 1 ;;
  esac
}
kt() {
  case "$*" in
    *' get deployment '*)
      jq -cn --arg image "\${LIVE_IMAGE:-$IMAGE}" --arg name "$(<"$WORK/mounted")" \
        '{metadata:{uid:"dep",annotations:{"deployment.kubernetes.io/revision":"1"}},spec:{template:{spec:{containers:[{name:"producer",image:$image}],volumes:[{name:"tls",secret:{secretName:$name}}]}}}}' ;;
    *' get pods '*)
      jq -cn --arg name "$(<"$WORK/mounted")" '{items:[{metadata:{uid:$name,ownerReferences:[{kind:"ReplicaSet",controller:true,name:"rs",uid:"rs"}]},
        spec:{nodeName:"node",volumes:[{name:"tls",secret:{secretName:$name}}]},status:{conditions:[{type:"Ready",status:"True"}]}}]}' ;;

    *' get secret secret-new '*) cat "$WORK/\${NEW_FIXTURE:-new.json}" ;;
    *' get secret secret-old '*) cat "$WORK/\${OLD_FIXTURE:-old.json}" ;;
    *) return 1 ;;
  esac
}
eval "$(declare -f chart_ok | { read -r name; printf 'actual_chart_ok ()\n'; command cat; })"
chart_ok() { :; }
row() {
  local operation=$1 direction=''
  shift
  for ((i=1; i <= $#; i++)); do
    if [[ "\${!i}" == --direction ]]; then direction=$((i+1)); direction=\${!direction}; break; fi
  done
  case "$operation" in
    inspect)
      jq -cn --arg peer "$(fp "$WORK/$(cat "$WORK/pin").crt")" --arg at "$(cat "$WORK/observed")" --arg uid "\${LIVE_UID:-expected}" --arg mixed "\${EXTRA_PIN:-}" \
        '{serverVersion:"16.10",otherSessions:0,method:"Outbound",phase:"activated",uid:$uid,intent:"original",clusterName:"target",
          peer:$peer,pins:([$peer] + (if $mixed == "" then [] else [$mixed] end)),observedAt:$at,operationId:"unattributed-fixture"}' ;;
    repin-plan)
      local from=old to=new
      if [[ "$direction" == rollback ]]; then from=new; to=old; fi
      jq -cn --arg id "$direction-id" --arg direction "$direction" --arg from "$from" --arg to "$to" --arg operator "\${LIVE_OPERATOR:-operator}" \
        '{operationId:$id,operation:"repin-plan",direction:$direction,from:{fingerprint:$from,expiresAt:"2035-01-01T00:00:00Z"},
          to:{fingerprint:$to,expiresAt:"2035-01-01T00:00:00Z"},operator:$operator}' ;;
    outbound-repin)
      append_log "repin $direction"
      local to=old
      [[ "$direction" != forward ]] || to=new
      printf '%s\n' "$to" > "$WORK/pin"
      [[ "\${LOSE_COMMIT:-}" != yes ]] || { echo 'The commit was not confirmed.' >&2; return 1; }
      jq -cn --arg at "$(cat "$WORK/observed")" --arg id "\${RESULT_ID:-$direction-id}" --argjson changed "\${RESULT_CHANGED:-1}" \
        '{observedAt:$at,changed:$changed,operationId:$id}' ;;
    *) return 1 ;;
  esac
}
newer() { printf '2027-01-01T00:00:00.123457+00:00\n' > "$WORK/observed"; }
approve() {
  approve_manifest "$(date -u -d '-1 minute' +%FT%TZ)" "$(date -u -d '+15 minutes' +%FT%TZ)" > /dev/null &&
    DIGEST=$(digest_file "$WORK/approval.json")
}
put_forward() { approve && helm_forward "$DIGEST" && repin_forward "$DIGEST"; }
`

const producerManifest = (secret, checksum) => `
apiVersion: apps/v1
kind: Deployment
metadata:
  name: observer
  namespace: observations
spec:
  template:
    metadata:
      annotations:
        openkubes.io/settings: "${checksum}"
    spec:
      containers:
      - name: producer
        image: producer@sha256:012345
      volumes:
      - name: tls
        secret:
          secretName: ${secret}
`

const outboundLeaves = new Map()

function outbound(command, fixtures = () => {}) {
  const work = mkdtempSync(join(tmpdir(), 'outbound-runbook-'))
  try {
    for (const [name, contents] of outboundLeaves) writeFileSync(join(work, name), contents, { mode: 0o600 })
    const file = name => readFileSync(join(work, name))
    writeFileSync(join(work, 'receiver-ca.crt'), file('old.crt'))
    for (const version of ['old', 'new']) {
      const secret = { immutable: version === 'new', metadata: { uid: `uid-${version}` },
        data: { 'tls.crt': file(`${version}.crt`).toString('base64'), 'tls.key': file(`${version}.key`).toString('base64'),
          'client-ca.crt': file('receiver-ca.crt').toString('base64') } }
      fixtures(version, secret, file)
      writeFileSync(join(work, `${version}.json`), JSON.stringify(secret))
    }
    writeFileSync(join(work, 'manifest-before.yaml'), producerManifest('secret-old', 'before'))
    writeFileSync(join(work, 'preview.yaml'), producerManifest('secret-new', 'after'))
    const result = spawnSync('bash', ['-c', `set -Eeuo pipefail\nsource "$HELPER"\n${OUTBOUND_MODEL}\n${command}`], {
      env: { PATH: process.env.PATH, WORK: work, HELPER: outboundHelper.pathname }, encoding: 'utf8', timeout: 20_000,
    })
    const read = name => { try { return file(name).toString().trim() } catch { return '' } }
    return { status: result.status, stderr: result.stderr, stdout: result.stdout, log: read('log').split('\n'),
      pin: read('pin'), mounted: read('mounted'), outcome: read('forward-outcome.json') }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

describe('Outbound Producer rotation runbook', { timeout: 25_000 }, () => {
  beforeAll(() => {
    // Cache only the generated fixtures; every case still gets its own mutable WORK and runs the helper.
    const work = mkdtempSync(join(tmpdir(), 'outbound-runbook-leaves-'))
    try {
      for (const version of ['old', 'new', 'foreign']) {
        const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
          '-nodes', '-days', '30', '-keyout', `${version}.key`, '-out', `${version}.crt`, '-subj', `/CN=${version}`],
        { cwd: work, encoding: 'utf8', timeout: 5000 })
        expect(result.status, result.stderr).toBe(0)
        for (const extension of ['key', 'crt']) {
          const name = `${version}.${extension}`
          outboundLeaves.set(name, readFileSync(join(work, name)))
        }
      }
    } finally { rmSync(work, { recursive: true, force: true }) }
  })

  it('sources the reviewed helper and has Bash syntax in every executable block', () => {
    expect(outboundRunbook).toContain('source scripts/enrollment-rotation/outbound-producer.sh')
    for (const source of [readFileSync(outboundHelper, 'utf8'), ...[...outboundRunbook.matchAll(/^\x60\x60\x60bash\n([\s\S]*?)^\x60\x60\x60$/gm)].map(match => match[1])]) {
      const result = spawnSync('bash', ['-n'], { input: source, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
    }
  })

  it('switches Helm before the pin and proves a newer observation at sub-millisecond precision', () => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      rotation_status | grep -F 'H=ours (deployed) S=new P=old'
      repin_forward "$DIGEST"
      if OBS_WAIT_SECONDS=0 wait_observation forward; then exit 9; fi
      newer
      OBS_WAIT_SECONDS=0 wait_observation forward`)
    expect(result).toMatchObject({ status: 0, pin: 'new', mounted: 'secret-new' })
    expect(result.log.filter(line => line !== 'ready')).toEqual(['upgrade', 'repin forward'])
    expect(result.stdout).toContain('.123457')
  })

  it.each(['failed', 'pending'])('restores only Helm after a %s upgrade', mode => {
    const result = outbound(`approve
      if FAIL_ROLLOUT=${mode} helm_forward "$DIGEST"; then exit 9; fi
      test "$(<"$WORK/mounted")" = "$NEW_SECRET"
      test "$(jq -er '.[0].status' "$WORK/history")" = deployed
      go_back "$DIGEST"`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old' })
    expect(result.log).toEqual(['upgrade', 'rollback'])
  })

  it('advises waiting for a future window without sealing the rotation', () => {
    const result = outbound(`approve_manifest "$(date -u -d '+1 minute' +%FT%TZ)" "$(date -u -d '+2 hours' +%FT%TZ)" > /dev/null
      rotation_status
      if helm_forward "$(digest_file "$WORK/approval.json")"; then exit 9; fi
      test ! -e "$WORK/back-started"`)
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining('Next: rotation_status (at window start)'), log: [''] })
  })

  const closedClock = `date() { if [[ "$*" == +%s ]]; then command date -d '+20 minutes' +%s; else command date "$@"; fi; }`
  it.each([
    ['unstaged', 'rm "$WORK/new-secret-uid"', 'stage_leaf'],
    ['staged but unapproved', ':', 'approve_manifest WINDOW_START WINDOW_CLOSE'],
    ['ready to switch', 'approve', 'helm_forward DIGEST'],
    ['window closed at baseline', `approve; ${closedClock}`, 'go_back DIGEST'],
    ['deployed replacement with the old pin', 'approve; helm_forward "$DIGEST"', 'repin_forward DIGEST'],
    ['closed window with old pin on the replacement', `approve; helm_forward "$DIGEST"; ${closedClock}`, 'go_back DIGEST'],
    ['committed forward in a closed window', `put_forward; ${closedClock}`, 'wait_observation forward'],
    ['pending replacement with the new pin', `put_forward; jq '.[1].status = "pending-upgrade"' "$WORK/history" > "$WORK/edited"; mv "$WORK/edited" "$WORK/history"`, 'go_back DIGEST'],
    ['return marker with the new pin', 'put_forward; touch "$WORK/back-started"', 'go_back DIGEST'],
    ['return marker with the old pin', 'approve; helm_forward "$DIGEST"; touch "$WORK/back-started"', 'go_back DIGEST'],
    ['baseline after a return', 'put_forward; go_back "$DIGEST"', 'wait_observation back'],
    ['baseline without a return marker after rollback', 'put_forward; go_back "$DIGEST"; rm "$WORK/back-started"', 'go_back DIGEST'],
    ['newer baseline without an approval or return marker', 'put_forward; go_back "$DIGEST"; rm "$WORK/back-started" "$WORK/approval.json"', 'prepare again with a new WORK'],
    ['baseline Helm but another Secret', 'approve; echo other > "$WORK/mounted"', 'go_back DIGEST'],
    ['failed rollback', 'put_forward; FAIL_ROLLBACK=failed go_back "$DIGEST" || :', 'go_back DIGEST'],
    ['pending upgrade', 'approve; FAIL_ROLLOUT=pending helm_forward "$DIGEST" || :', 'go_back DIGEST'],
    ['foreign manifest', 'approve; helm_forward "$DIGEST"; REVISION6=old.crt', 'manual recovery (see runbook)'],
    ['foreign pin', 'approve; helm_forward "$DIGEST"; echo foreign > "$WORK/pin"', 'manual recovery (see runbook)'],
    ['foreign image at baseline', 'approve; LIVE_IMAGE=other', 'manual recovery (see runbook)'],
    ['foreign mount with replacement Helm', 'approve; helm_forward "$DIGEST"; echo other > "$WORK/mounted"', 'manual recovery (see runbook)'],
    ['expired old leaf before return', `approve; FAIL_ROLLOUT=failed helm_forward "$DIGEST" || :;
      openssl() { if [[ "$*" == *'old.crt'*'-checkend'* ]]; then return 1; fi; command openssl "$@"; }`, 'manual recovery (see runbook; old leaf is not live)'],
  ])('reports the next command for %s', (_, setup, next) => {
    const result = outbound(`${setup}\nrotation_status`)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim().split('\n').at(-1)).toBe(`Next: ${next}`)
  })

  it('allows a forward retry only if Helm created no revision', () => {
    const result = outbound(`approve
      if FAIL_ROLLOUT=no-revision helm_forward "$DIGEST"; then exit 9; fi
      rotation_status | grep -F 'Next: helm_forward DIGEST'
      helm_forward "$DIGEST"
      if helm_forward "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-new', log: ['upgrade', 'upgrade'] })
  })

  it('refuses a second forward after losing the return marker', () => {
    const result = outbound(`put_forward
      go_back "$DIGEST"
      rm "$WORK/back-started"
      rotation_status
      if helm_forward "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old', log: ['upgrade', 'repin forward', 'rollback', 'repin rollback'],
      stdout: expect.stringContaining('Next: go_back DIGEST') })
  })

  it('never reopens forward when a Helm-only abort failed before creating a revision', () => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      if FAIL_ROLLBACK=no-revision go_back "$DIGEST"; then exit 9; fi
      if repin_forward "$DIGEST"; then exit 9; fi
      go_back "$DIGEST"
      if helm_forward "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old' })
    expect(result.log.filter(line => line !== 'ready')).toEqual(['upgrade', 'rollback', 'rollback'])
  })

  it.each(['failed', 'pending-rollback'])('retries a %s rollback before reversing the pin', status => {
    const result = outbound(`put_forward
      if FAIL_ROLLBACK=${status} go_back "$DIGEST"; then exit 9; fi
      rotation_status | grep -F 'H=baseline-incomplete (${status}) S=old P=new'
      go_back "$DIGEST"
      newer
      wait_observation back`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old' })
    expect(result.log.filter(line => line !== 'ready')).toEqual(['upgrade', 'repin forward', 'rollback', 'rollback', 'repin rollback'])
  })

  it.each([
    ['missing Secret', 'NEW_FIXTURE=missing.json', () => {}],
    ['missing key', '', (name, secret) => { if (name === 'new') delete secret.data['tls.key'] }],
    ['key mismatch', '', (name, secret, read) => { if (name === 'new') secret.data['tls.key'] = read('old.key').toString('base64') }],
    ['substituted Secret', '', (name, secret) => { if (name === 'new') secret.metadata.uid = 'substitution' }],
    ['foreign certificate', '', (name, secret, read) => { if (name === 'new') secret.data['tls.crt'] = read('old.crt').toString('base64') }],
    ['foreign receiver CA', '', (name, secret, read) => { if (name === 'new') secret.data['client-ca.crt'] = read('new.crt').toString('base64') }],
    ['mutable Secret', '', (name, secret) => { if (name === 'new') secret.immutable = false }],
  ])('refuses the approval manifest with a %s', (_, setup, fixtures) => {
    const result = outbound(`${setup}\nif approve; then exit 9; fi`, fixtures)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old', log: [''] })
  })

  it.each([
    ['foreign revision', 'REVISION6=old.crt'],
    ['missing historical revision', `printf '[%s,%s,{"revision":8,"chart":"producer-0.9.0","status":"deployed"}]\\n' "$ORIGINAL" "$CURRENT" > "$WORK/history"`],
    ['foreign chart with matching manifests', `jq '.[1].chart = "producer-0.9.1"' "$WORK/history" > "$WORK/edited"; mv "$WORK/edited" "$WORK/history"`],
  ])('stops at a %s without reversing the pin', (_, setup) => {
    const result = outbound(`put_forward\n${setup}\nif go_back "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, pin: 'new', mounted: 'secret-new' })
    expect(result.log.includes('rollback')).toBe(false)
    expect(result.log.some(line => line.endsWith('rollback') && line.startsWith('repin'))).toBe(false)
  })

  it('recovers from a baseline revision without relying on Helm descriptions or a side ledger', () => {
    const result = outbound(`put_forward
      printf '[%s,%s,%s]\n' "$ORIGINAL" "$CURRENT" '{"revision":7,"status":"deployed","chart":"producer-0.9.0","description":"arbitrary text"}' > "$WORK/history"
      printf '%s\n' "$OLD_SECRET" > "$WORK/mounted"
      go_back "$DIGEST"`)
    expect(result).toMatchObject({ status: 0, pin: 'old', mounted: 'secret-old', log: ['upgrade', 'repin forward', 'repin rollback'] })
  })

  it.each([
    ['unapproved digest', '', 'helm_forward wrong'],
    ['modified approved manifest', 'echo >> "$WORK/approval.json"', 'helm_forward "$DIGEST"'],
    ['wrong forward repin digest', 'helm_forward "$DIGEST"', 'repin_forward "$(printf %064d 1)"'],
    ['WORK held by another lock', 'exec {other}< "$WORK"; flock -n "$other"', 'helm_forward "$DIGEST"'],
    ['different rendering', `printf '\\n---\\nkind: Secret\\nmetadata: {name: extra}\\n' >> "$WORK/preview.yaml"`, 'helm_forward "$DIGEST"'],
    ['different live image', 'LIVE_IMAGE=other', 'helm_forward "$DIGEST"'],
    ['too little approved time left', `date() { if [[ "$*" == +%s ]]; then command date -d '+10 minutes' +%s; else command date "$@"; fi; }`, 'helm_forward "$DIGEST"'],
    ['different baseline mount', 'echo secret-new > "$WORK/mounted"', 'helm_forward "$DIGEST"'],
    ['unknown return digest', 'helm_forward "$DIGEST"', 'go_back wrong'],
    ['foreign pin on return', 'helm_forward "$DIGEST"; echo foreign > "$WORK/pin"', 'go_back "$DIGEST"'],
    ['insecure WORK mode', 'chmod 755 "$WORK"', 'helm_forward "$DIGEST"'],
    ['a symlink to WORK', 'ln -s "$WORK" "$WORK/link"; WORK="$WORK/link"', 'helm_forward "$DIGEST"'],
    ['pin drift after publisher wait', `helm_forward "$DIGEST"; drain() { echo foreign > "$WORK/pin"; }`, 'repin_forward "$DIGEST"'],
    ['live Secret drift after publisher wait', `helm_forward "$DIGEST"; drain() { echo "$OLD_SECRET" > "$WORK/mounted"; }`, 'repin_forward "$DIGEST"'],
    ['Helm status changes after drain', `helm_forward "$DIGEST"; drain() { jq '.[1].status = "pending-upgrade"' "$WORK/history" > "$WORK/edited"; mv "$WORK/edited" "$WORK/history"; }`, 'repin_forward "$DIGEST"'],
    ['a not-yet-live old leaf on return', `helm_forward "$DIGEST"; openssl() { if [[ "$*" == *'old.crt'*'-startdate'* ]]; then echo 'notBefore=Jan 1 00:00:00 2099 GMT'; else command openssl "$@"; fi; }`, 'go_back "$DIGEST"'],
    ['wrong initial pin', 'echo new > "$WORK/pin"', 'helm_forward "$DIGEST"'],
    ['different enrollment identity', 'LIVE_UID=foreign', 'helm_forward "$DIGEST"'],
    ['an inconsistent stored pin bundle', 'EXTRA_PIN=foreign', 'helm_forward "$DIGEST"'],
    ['baseline changes during preview', `eval "$(declare -f preview | { read -r name; printf 'actual_preview ()\\n'; command cat; })"; preview() { actual_preview && echo new > "$WORK/pin"; }`, 'helm_forward "$DIGEST"'],
    ['new Helm revision during preview', `eval "$(declare -f preview | { read -r name; printf 'actual_preview ()\\n'; command cat; })"
      preview() { actual_preview && jq --argjson rev "$((REV+1))" '. + [(.[0] | .revision = $rev)]' "$WORK/history" > "$WORK/edited" && mv "$WORK/edited" "$WORK/history"; REVISION6=manifest-before.yaml; }`, 'helm_forward "$DIGEST"'],
    ['non-live old leaf', `openssl() { if [[ "$*" == *'old.crt'*'-checkend'* ]]; then return 1; fi; command openssl "$@"; }`, 'helm_forward "$DIGEST"'],
    ['plan drift', 'helm_forward "$DIGEST"; LIVE_OPERATOR=another', 'repin_forward "$DIGEST"'],
    ['closed window after publisher wait', `helm_forward "$DIGEST"; drain() { date() { if [[ "$*" == +%s ]]; then command date -d '+20 minutes' +%s; else command date "$@"; fi; }; }`, 'repin_forward "$DIGEST"'],
    ['forward before deployed', 'FAIL_ROLLOUT=pending helm_forward "$DIGEST" || :', 'repin_forward "$DIGEST"'],
    ['no captured forward Pod UID', 'helm_forward "$DIGEST"; rm "$WORK/forward-pods.json"', 'repin_forward "$DIGEST"'],
  ])('declines to write with %s', (_, setup, call) => {
    const result = outbound(`approve\n${setup}\ntouch "$WORK/log"\nwrites() { awk '/^(upgrade|rollback|repin)/' "$WORK/log"; }\nbefore=$(writes)\nif ${call}; then exit 9; fi\n[[ $(writes) == "$before" ]]`)
    expect(result.status, result.stderr).toBe(0)
  })

  it.each([
    ['incorrect chart digest', 'CHART_SHA256=$(printf %064d 1)'],
    ['incorrect chart identity', 'FIXTURE_CHART_NAME=foreign'],
    ['incorrect chart version', 'FIXTURE_VERSION=9.9.9'],
  ])('refuses %s', (_, setup) => {
    const result = outbound(`CHART="$WORK/chart.tgz"
      printf fixture > "$CHART"
      CHART_SHA256=$(digest_file "$CHART")
      actual_chart_ok
      ${setup}
      if actual_chart_ok; then exit 9; fi`)
    expect(result.status, result.stderr).toBe(0)
  })

  it('does not reverse the pin if a successful Helm command did not restore the Secret', () => {
    const result = outbound(`put_forward
      drain() { :; }
      if KEEP_MOUNT=yes go_back "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, pin: 'new', mounted: 'secret-new', log: ['upgrade', 'repin forward', 'rollback'],
      stderr: expect.stringContaining('manual recovery procedure') })
  })

  it.each([
    ['a failed return drain', 'drain() { return 1; }'],
    ['mount drift after return drain', 'drain() { echo "$NEW_SECRET" > "$WORK/mounted"; }'],
    ['pin drift after return drain', 'drain() { echo foreign > "$WORK/pin"; }'],
  ])('blocks the reverse repin on %s', (_, setup) => {
    const result = outbound(`put_forward
      ${setup}
      if go_back "$DIGEST"; then exit 9; fi`)
    expect(result).toMatchObject({ status: 0, log: ['upgrade', 'repin forward', 'rollback'] })
  })

  it.each([['old', 'forward'], ['new', 'forward'], ['old', 'rollback']])('rechecks the %s leaf after planning a %s write', (leaf, direction) => {
    const result = outbound(`${direction === 'forward' ? 'approve; helm_forward "$DIGEST"' : 'put_forward'}
      eval "$(declare -f row | { read -r name; printf 'actual_row ()\\n'; command cat; })"
      row() { if [[ "$1" == repin-plan ]]; then touch "$WORK/after-plan"; fi; actual_row "$@"; }
      openssl() { if [[ -e "$WORK/after-plan" && "$*" == *'${leaf}.crt'*'-checkend'* ]]; then return 1; fi; command openssl "$@"; }
      if ${direction === 'forward' ? 'repin_forward' : 'go_back'} "$DIGEST"; then exit 9; fi
      test -e "$WORK/after-plan"`)
    expect(result).toMatchObject({ status: 0, pin: direction === 'forward' ? 'old' : 'new',
      log: direction === 'forward' ? ['upgrade'] : ['upgrade', 'repin forward', 'rollback'] })
  })

  it('rechecks the old leaf immediately before writing a Helm rollback', () => {
    const result = outbound(`put_forward
      eval "$(declare -f active_pods | { read -r name; printf 'actual_pods ()\\n'; command cat; })"
      active_pods() { touch "$WORK/after-snapshot"; actual_pods; }
      openssl() { if [[ -e "$WORK/after-snapshot" && "$*" == *'old.crt'*'-checkend'* ]]; then return 1; fi; command openssl "$@"; }
      if go_back "$DIGEST"; then exit 9; fi
      test -e "$WORK/after-snapshot"`)
    expect(result).toMatchObject({ status: 0, pin: 'new', log: ['upgrade', 'repin forward'] })
  })

  it('does not overwrite an existing approval', () => {
    const result = outbound(`approve
      if approve_manifest "$(date -u -d '-2 minutes' +%FT%TZ)" "$(date -u -d '+1 hour' +%FT%TZ)"; then exit 9; fi
      test "$(digest_file "$WORK/approval.json")" = "$DIGEST"`)
    expect(result).toMatchObject({ status: 0, log: [''] })
  })

  it.each([0, 2])('accepts no confirmed outcome when %i rows changed', changed => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      if RESULT_CHANGED=${changed} repin_forward "$DIGEST"; then exit 9; fi
      test ! -e "$WORK/forward-outcome.json"`)
    expect(result).toMatchObject({ status: 0, outcome: '' })
  })

  it('accepts no confirmed outcome on a foreign returned ID', () => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      if RESULT_ID=foreign repin_forward "$DIGEST"; then exit 9; fi
      test ! -e "$WORK/forward-outcome.json"`)
    expect(result).toMatchObject({ status: 0, pin: 'new', outcome: '' })
  })

  it.each([
    ['Helm is failed, even with the old mount', 'approve; FAIL_ROLLOUT=failed helm_forward "$DIGEST" || :; echo "$OLD_SECRET" > "$WORK/mounted"'],
    ['Helm is baseline but the mount is wrong', 'echo other > "$WORK/mounted"'],
  ])('cannot prove a return while %s', (_, setup) => {
    const result = outbound(`${setup}
      printf '%s' '{"observedAt":"2027-01-01T00:00:00Z"}' > "$WORK/back-outcome.json"
      newer
      OBS_WAIT_SECONDS=0 wait_observation back`)
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('return to baseline') })
  })

  it('takes a new observation baseline on a repeated return with no confirmed write', () => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      go_back "$DIGEST"
      newer
      echo other > "$WORK/mounted"
      go_back "$DIGEST"
      jq -e '.attribution == "unknown" and .observedAt == "2027-01-01T00:00:00.123457+00:00"' "$WORK/back-outcome.json"
      if OBS_WAIT_SECONDS=0 wait_observation back; then exit 9; fi
      printf '%s\\n' '2027-01-01T00:00:00.123458+00:00' > "$WORK/observed"
      OBS_WAIT_SECONDS=0 wait_observation back`)
    expect(result).toMatchObject({ status: 0, log: ['upgrade', 'rollback', 'rollback'],
      stderr: expect.stringContaining('Timed out waiting') })
  })

  it('preserves a confirmed reverse outcome when repeated return is a no-op', () => {
    const result = outbound(`put_forward
      go_back "$DIGEST"
      cp "$WORK/back-outcome.json" "$WORK/confirmed.json"
      newer
      go_back "$DIGEST"
      cmp "$WORK/back-outcome.json" "$WORK/confirmed.json"`)
    expect(result).toMatchObject({ status: 0, log: ['upgrade', 'repin forward', 'rollback', 'repin rollback'] })
  })

  it('rejects an operator-supplied observation baseline', () => {
    const result = outbound('OBS_WAIT_SECONDS=0 wait_observation back 2027-01-01T00:00:00Z')
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('helper reads the baseline') })
  })

  it.each(['', 'yesterday', '2027-02-31T01:02:03Z'])('rejects invalid observation baseline %j', baseline => {
    const result = outbound(`printf '%s' '{"observedAt":"${baseline}"}' > "$WORK/back-outcome.json"\nOBS_WAIT_SECONDS=0 wait_observation back`)
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('baseline is not an ISO timestamp') })
  })

  it.each([
    ['a terminating Pod', '.[0].metadata.deletionTimestamp = "2027-01-01T00:00:00Z"'],
    ['two Pods, even if the old one is terminating', '. += [(.[0] | .metadata.uid = "previous" | .metadata.deletionTimestamp = "2027-01-01T00:00:00Z")]'],
    ['the previous publisher UID', '.[0].metadata.uid = "previous"'],
    ['an unready Pod', '.[0].status.conditions[0].status = "False"'],
    ['a wrong Secret mount', '.[0].spec.volumes[0].secret.secretName = "other"'],
  ])('does not allow %s through the Pod gate', (_, edit) => {
    const result = outbound(`if active_pods | jq '${edit}' | pod_ready "$OLD_SECRET" '["previous"]'; then exit 9; fi
      active_pods | pod_ready "$OLD_SECRET" '["previous"]'`)
    expect(result.status, result.stderr).toBe(0)
  })

  it('stops when a newer observation exists under the wrong pin', () => {
    const result = outbound(`put_forward\nnewer\necho old > "$WORK/pin"\nOBS_WAIT_SECONDS=0 wait_observation forward`)
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('expected pin is not active') })
  })

  it('stops if a publication advances under a pin changed during polling', () => {
    const result = outbound(`put_forward
      sleep() { newer; echo old > "$WORK/pin"; }
      OBS_WAIT_SECONDS=2 wait_observation forward`)
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('pin changed while waiting') })
  })

  it('times out when the accepted observation did not advance', () => {
    const result = outbound(`put_forward
      OBS_WAIT_SECONDS=0 wait_observation forward`)
    expect(result).toMatchObject({ status: 1, pin: 'new' })
    expect(result.stderr).toContain('Timed out waiting')
  })

  it('recovers a lost commit by inspecting the pin and waiting for another publication', () => {
    const result = outbound(`approve
      helm_forward "$DIGEST"
      if LOSE_COMMIT=yes repin_forward "$DIGEST"; then exit 9; fi
      repin_forward "$DIGEST"
      newer
      OBS_WAIT_SECONDS=0 wait_observation forward`)
    expect(result).toMatchObject({ status: 0, pin: 'new', mounted: 'secret-new', outcome: expect.stringContaining('"attribution":"unknown"') })
    expect(JSON.parse(result.outcome)).not.toHaveProperty('operationId')
    expect(result.log.filter(line => line === 'repin forward')).toHaveLength(1)
    expect(result.stdout).toContain('already applied')
  })
})
