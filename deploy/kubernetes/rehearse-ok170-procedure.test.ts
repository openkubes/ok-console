// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import * as procedure from './rehearse-ok170/procedure.mjs'
import { bashBlocks, commands } from './fixtures/ok170-rehearsal/procedure-markdown'
import { positiveProcedure, procedureCases, repeatHandover } from './fixtures/ok170-rehearsal/procedure-cases.mjs'

afterEach(() => setImmediate())

vi.setConfig({ testTimeout: 30_000 })
const api = { ...procedure, url: new URL('./rehearse-ok170/procedure.mjs', import.meta.url).href }
const markdown = readFileSync(new URL('../../docs/evidence/ok-170/maintenance-procedure.md', import.meta.url), 'utf8')
const lines = markdown.split('\n')

it('pins the exact documented wrapper bytes inside the Bash fence', () => {
  const block = bashBlocks(markdown).find((match) => match[3].includes('gate() {'))!
  const body = lines.slice(120, 132).join('\n') + '\n'
  expect(block[3].startsWith(body)).toBe(true)
  expect(createHash('sha256').update(body).digest('hex')).toBe(procedure.WRAPPER_SHA256)
})

it('anchors each table command verbatim in the reviewed Bash fence or procedure row', () => {
  const fenced = commands(markdown)
  for (const [id, entry] of Object.entries(procedure.COMMANDS)) {
    const { line, text } = entry
    expect(text, id).not.toContain('--force-conflicts')
    if (fenced.some((invocation) => invocation.line === line && invocation.shell === text)) continue
    const row = lines[line - 1]
    expect(row, id).toContain('`' + text.replace(/^(then|later) /, '') + '`')
    if (/^(then|later) /.test(text)) expect(row, id).toContain(text.replace(' -f', ' `-f') + '`')
    if (/^(?:(?:then|later) )?-f /.test(text)) {
      const fallback = procedure.DEFAULT_APPLY
      expect(fallback.line).toBe(96)
      expect(lines[95]).toContain('`' + fallback.text + '`')
    }
  }
  expect(lines[97]).toContain('`PROCEDURE_MANAGER=' + procedure.PROCEDURE_MANAGER + '`')
  expect(procedure.CONTINUITY_READ).toMatchObject({ line: 225 })
  expect(lines[224]).toContain('record generation and resourceVersion of the Console and producer Deployments, the producer Service, the cluster-observations ConfigMap and the Ingress')
  for (const phase of Object.values(procedure.PHASE_BOUNDS)) {
    expect(lines[phase.line - 1]).toContain(`${phase.text} — CHANGES ok-shared (≤${phase.bound! / 60} min`)
  }
  expect(procedure.derivedCommands.inspect).toMatchObject({ line: 225, text: '', changes: [] })
  for (const id of ['recovery-bootstrap', 'recovery-post'] as const) {
    const recovery = procedure.derivedCommands[id]
    expect(recovery).toMatchObject({ line: 244, text: '-f "$ARTIFACT"', changes: ['Deployment/ok-console'], bound: 180 })
    expect(lines[recovery.line - 1]).toContain('k apply --server-side --field-manager=ok-172-live -f ')
    expect(lines[recovery.line - 1]).toContain(`≤${recovery.bound} s per Deployment`)
  }
  const [, producer, console] = /Producer ≤(\d+) s, Console ≤(\d+) s/.exec(lines[255])!
  expect(procedure.COMMANDS['initial-producer'].bound).toBe(Number(producer))
  expect(procedure.COMMANDS['initial-console'].bound).toBe(Number(console))
  for (const entry of Object.values(procedure.COMMANDS)) {
    if (entry.bound !== null) expect(lines[entry.line - 1]).toContain(`≤${entry.bound} s`)
  }
})

async function withFixture(run: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-procedure-test-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

for (const row of procedureCases) it(row.id, () => withFixture((dir) => row.run(api, dir)))
it('runs a phase in one Bash child and records derived post-apply versions, the next baseline, and private evidence', () =>
  withFixture((dir) => positiveProcedure(api, dir)))
it('records ph1 and ph2 separately and opens ph2 on the post-PU snapshot', () =>
  withFixture((dir) => repeatHandover(api, dir)))
