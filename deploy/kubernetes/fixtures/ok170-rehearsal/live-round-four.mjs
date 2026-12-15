import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deployBegan } from '../../rehearse-ok170/live.mjs'

const producer = 'observed-state-producer'
const consoleName = 'ok-console'
const states = { [consoleName]: 'C0_ROLLBACK', [producer]: 'P0_MANIFEST', [producer + '-service']: 'WITHDRAW' }
const id = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')

export function roundFourCases(fakeLive, journal) {
  const prepare = (config) => {
    journal(config, { gate: 'G2-control', outcome: 'PASS' })
    journal(config, { id: id(1), gate: 'G3-rollback', extra: { appliedThrough: 2 } })
    for (const [order, object, from, to] of [[1, producer, 'P1_MANIFEST', 'P0_MANIFEST'], [2, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK']]) {
      journal(config, { kind: 'result', id: id(order), extra: { order, object, from, to, artifact: to } })
    }
  }
  const later = (config, kind = 'gate', mode = 'apply') => journal(config, {
    kind, mode, gate: 'G3-forward', id: id(3),
    extra: kind === 'gate' ? { approval: undefined, executionStarted: undefined, appliedThrough: 2 }
      : { order: 3, object: producer, from: 'P0_MANIFEST', to: 'P1_MANIFEST', artifact: 'P1_MANIFEST', ...(kind === 'result' && { outcome: 'REFUSED' }) },
  })
  const result = {
    'later-dry-stop': async (api) => {
      const proof = await fakeLive(api.runLive, 'g3', { resumeForward: true, states, prepare: (config) => { prepare(config); later(config, 'gate', 'dry') } })
      assert.match(proof.result?.message ?? '', /resume.*Use Recovery E/)
      assert.deepEqual(proof.calls, [])
    },
    'attempt-extra-refused': async (api) => {
      const proof = await fakeLive(api.runLive, 'g1', {
        context: 'wrong', prepare: (config) => journal(config, { kind: 'attempt', outcome: 'REFUSED' }),
      })
      assert.match(proof.result?.message ?? '', /attempt must not contain outcome/)
      assert.deepEqual(proof.calls, [])
    },
    'unresolved-classification': async (api) => {
      for (const outcome of ['REFUSED', 'NOT_INVOKED', undefined]) {
        assert.equal((api.deployBegan ?? deployBegan)({ kind: 'attempt', outcome }), true)
      }
    },
    'lock-cleanup': async (api) => {
      for (const command of ['g1', 'close']) for (const fail of [false, true]) {
        let lockPath
        const proof = await fakeLive(api.runLive, command, {
          context: fail ? 'wrong' : undefined,
          prepare: (config) => { lockPath = join(config.evidenceDirectory, 'live.lock') },
          onGo: () => assert.ok(existsSync(lockPath)),
          afterRun: () => assert.equal(existsSync(lockPath), false),
          ...(command === 'close' && fail ? { prepare: (config) => {
            lockPath = join(config.evidenceDirectory, 'live.lock')
            journal(config, { kind: 'oidc', extra: { at: new Date(1900000000000).toISOString() } })
          } } : {}),
        })
        assert.equal(!!proof.result, fail)
        assert.equal(existsSync(lockPath), false)
      }
    },
    'concurrent-run': async (api) => {
      const proof = await fakeLive(api.runLive, 'g1', { onGo: async (config) => {
        const path = join(config.evidenceDirectory, 'live.lock')
        const bytes = readFileSync(path, 'utf8')
        const lock = JSON.parse(bytes)
        assert.equal(lock.pid, process.pid)
        assert.ok(Number.isFinite(Date.parse(lock.startedAt)))
        for (const command of ['g1', 'close']) {
          let error
          const calls = []
          try { await api.runLive(command, config, { ask: async () => 'GO G1 fixture', operator: (...args) => calls.push(args), command: async () => { throw new Error('STOP fixture unexpected competing reader') } }) }
          catch (caught) { error = caught }
          assert.ok(error?.message.includes(path))
          assert.deepEqual(calls, [])
          assert.equal(readFileSync(path, 'utf8'), bytes)
        }
      } })
      assert.ok(proof.result === undefined, proof.result?.message)
    },
  }
  for (const kind of ['gate', 'attempt', 'result', 'changed']) {
    result['during-go-' + kind] = async (api) => {
      const proof = await fakeLive(api.runLive, 'g3', {
        resumeForward: true, states, prepare, onGo: (config, _, gate) => {
          if (gate !== 'G3-forward') return
          if (kind !== 'changed') return later(config, kind)
          const path = join(config.evidenceDirectory, readdirSync(config.evidenceDirectory).find((name) => name.startsWith('result-')))
          const record = JSON.parse(readFileSync(path, 'utf8'))
          record.operatorNote = 'changed during approval'
          writeFileSync(path, JSON.stringify(record))
        },
      })
      assert.match(proof.result?.message ?? '', /journal changed during approval; re-run/)
      assert.deepEqual(proof.calls, [])
      const orders = proof.journal.filter(({ kind }) => kind === 'gate').map(({ gateOrder }) => gateOrder)
      assert.equal(new Set(orders).size, orders.length)
    }
  }
  return result
}
