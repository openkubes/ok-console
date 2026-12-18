import assert from 'node:assert/strict'
import { closeSync, existsSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const producer = 'observed-state-producer'
const consoleName = 'ok-console'
const service = producer + '-service'
const states = { [consoleName]: 'C0_ROLLBACK', [producer]: 'P0_MANIFEST', [service]: 'WITHDRAW' }
const id = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')

export function roundFiveCases(fakeLive, journal, fixture) {
  const prepare = (config, outcome) => {
    journal(config, { gate: 'G2-control', outcome: 'PASS' })
    const gate = 'G3-rollback'
    journal(config, { id: id(1), gate, extra: { appliedThrough: 4 } })
    for (const [n, object, from, to] of [[1, producer, 'P1_MANIFEST', 'P0_MANIFEST'], [2, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK']]) {
      const extra = { object, from, to, artifact: to, order: 2 * n - 1 }
      journal(config, { kind: 'attempt', id: id(n), gate, extra, ...(n === 2 && { outcome }) })
      journal(config, { kind: 'result', id: id(n), gate, extra: { ...extra, order: 2 * n } })
    }
  }
  return {
    'approved-plan-during-go': async (api) => {
      const proof = await fakeLive(api.runLive, 'g3', {
        resumeForward: true, states, prepare: (config) => prepare(config),
        onGo: (_, changed, gate) => { if (gate === 'G3-forward') changed[consoleName] = 'SAME_EPOCH_RESTORE' },
      })
      assert.match(proof.result?.message ?? '', /deployment fingerprint mismatch for ok-console C0_ROLLBACK/)
      assert.deepEqual(proof.calls, [])
      assert.ok(proof.notices.some((line) => line.startsWith('[') && line.includes('C0_ROLLBACK')))
    },
    'malformed-attempt-gate-order': async (api) => {
      const proof = await fakeLive(api.runLive, 'g3', { resumeForward: true, states, prepare: (config) => {
        prepare(config, 'REFUSED')
        journal(config, { mode: 'dry', id: id(3), gate: 'G3-withdraw', outcome: 'DRY' })
      } })
      assert.match(proof.result?.message ?? '', /attempt must not contain outcome/)
      const gates = proof.journal.filter(({ kind }) => kind === 'gate')
      assert.equal(proof.records['g3-forward.json'].gateOrder, 4)
      assert.equal(new Set(gates.map(({ gateOrder }) => gateOrder)).size, gates.length)
      assert.deepEqual(proof.calls, [])
      // Case B exactly: two existing apply gates -> STOP order 3.
      const b = await fakeLive(api.runLive, 'g3', { resumeForward: true, states, prepare: (config) => prepare(config, 'REFUSED') })
      assert.equal(b.records['g3-forward.json'].gateOrder, 3)
    },
    'unknown-journal-route': async (api) => {
      for (const invalid of ['schema', 'json', 'unreadable']) {
        let path
        const proof = await fakeLive(api.runLive, 'g1', {
          prepare: (config) => {
            journal(config, { kind: 'attempt', outcome: 'REFUSED' })
            path = join(config.evidenceDirectory, readdirSync(config.evidenceDirectory).find((name) => name.startsWith('attempt-')))
            if (invalid === 'json') writeFileSync(path, '{')
            if (invalid === 'unreadable') { rmSync(path); symlinkSync(path + '.missing', path) }
          },
          afterRun: () => rmSync(path, { force: true }),
        })
        assert.ok(proof.result)
        assert.deepEqual(proof.calls, [])
        assert.ok(proof.notices.some((line) => line === 'STOP G1. Stop and use Recovery E.'))
        assert.ok(proof.notices.every((line) => !line.includes('H undo')))
        assert.equal(proof.records['g1.json'].g1Started, true)
        assert.equal(proof.records['g1.json'].g1StartedBasis, 'unknown-treated-as-true')
      }
    },
    'lock-release-warning': async (api) => {
      for (const fail of [false, true]) {
        const proof = await fakeLive(api.runLive, 'g1', {
          fail: fail ? 'P1_MANIFEST' : undefined,
          onGo: (config) => rmSync(join(config.evidenceDirectory, 'live.lock')),
        })
        assert.ok(fail ? /operator command failed/.test(proof.result?.message ?? '') : proof.result === undefined, proof.result?.message)
        assert.equal(proof.records['g1.json'].outcome, fail ? 'STOP' : 'PASS')
        assert.ok(proof.notices.some((line) => /Live lock warning: ENOENT/.test(line)))
      }
    },
    'lock-replaced-owner': async (api) => {
      const proof = await fakeLive(api.runLive, 'g1', {
        onGo: (config) => {
          const path = join(config.evidenceDirectory, 'live.lock')
          renameSync(path, path + '.original')
          writeFileSync(path, 'other owner')
        },
        afterRun: (config) => {
          const path = join(config.evidenceDirectory, 'live.lock')
          assert.ok(existsSync(path), 'replacement lock retained')
          assert.equal(readFileSync(path, 'utf8'), 'other owner')
        },
      })
      assert.ok(proof.result === undefined, proof.result?.message)
      assert.ok(proof.notices.some((line) => line.includes('ownership changed')))
    },
    'lock-close-warning': async (api) => {
      const proof = await fakeLive(api.runLive, 'g1', { onGo: (config) => {
        const path = join(config.evidenceDirectory, 'live.lock')
        const fd = readdirSync('/proc/self/fd').find((fd) => { try { return readlinkSync('/proc/self/fd/' + fd) === path } catch { return false } })
        assert.ok(fd)
        closeSync(Number(fd))
      } })
      assert.ok(proof.result === undefined, proof.result?.message)
      assert.equal(proof.records['g1.json'].outcome, 'PASS')
      assert.equal(proof.notices.filter((line) => line === 'Live lock warning: EBADF').length, 2)
    },
    'lock-acquire-code': async (api) => {
      const f = fixture()
      try {
        const file = join(f.root, 'file')
        writeFileSync(file, '')
        let error
        try { await api.runLive('g1', { ...f.config, evidenceDirectory: file }) } catch (caught) { error = caught }
        assert.match(error?.message ?? '', /STOP live cannot acquire journal lock: ENOTDIR/)
        assert.ok(!error.message.includes('remove it by hand'))
      } finally { f.close() }
    },
  }
}
