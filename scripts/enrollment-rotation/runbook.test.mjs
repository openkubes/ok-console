// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { successResponse } from '../../bff/contract.mjs'
import { clusterListProjection, evidenceProjection } from '../../bff/presentation.mjs'
import { OPERATIONS } from './enrollment-row.mjs'

const runbook = readFileSync(new URL('../../deploy/kubernetes/overlays/ok-shared-live/remote-leaf-rotation.md', import.meta.url), 'utf8')
const blocks = [...runbook.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(match => match[1])
const snippets = [...runbook.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map(match => match[1])
const flagsIn = text => [...text.matchAll(/--([a-z][a-z0-9-]*)/g)].map(match => match[1])

describe('remote leaf rotation runbook', () => {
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
    const functions = blocks.find(block => block.startsWith('catalogue() {'))
    const check = async (after) => {
      writeFileSync(join(work, 'catalogue-before.json'), await collect('2027-01-08T10:00:00.123Z'))
      writeFileSync(join(work, 'after.json'), after)
      return spawnSync('bash', ['-c', `set -Eeuo pipefail\n${functions}\nunchanged "$WORK/after.json" 2027-01-08T10:05:00Z\necho passed`],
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
