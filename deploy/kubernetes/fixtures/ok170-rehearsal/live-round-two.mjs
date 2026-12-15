import assert from 'node:assert/strict'

const service = 'observed-state-producer-service'
const producer = 'observed-state-producer'
const consoleName = 'ok-console'
const windowTime = (offset) => new Date(1800000000000 + offset).toISOString()
const artifacts = (proof) => proof.calls.map((args) => args[4])
const denied = /requires a recorded STOP/

export function roundTwoCases(fakeLive, journalFixture) {
  const authorizable = { recoveryAuthorized: true }
  const withdraw = { [service]: 'WITHDRAW' }
  const provenance = (config, order, object, from, to, kind = 'result') => journalFixture(config, {
    kind, id: '10000000-0000-4000-8000-' + String(order).padStart(12, '0'),
    extra: { order, object, from, to, artifact: to },
  })
  const finishedG1 = (config) => {
    journalFixture(config, { outcome: 'PASS', extra: { appliedThrough: 2 } })
    provenance(config, 1, producer, 'G0', 'P1_MANIFEST')
    provenance(config, 2, consoleName, 'G0', 'C1_UPGRADE')
  }
  const forward = (config) => {
    journalFixture(config, { gate: 'G2-control', outcome: 'PASS' })
    journalFixture(config, { gate: 'G3-rollback', id: '20000000-0000-4000-8000-000000000001', extra: { appliedThrough: 2 } })
    provenance(config, 1, producer, 'P1_MANIFEST', 'P0_MANIFEST')
    provenance(config, 2, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK')
  }
  const states = { [consoleName]: 'C0_ROLLBACK', [producer]: 'P0_MANIFEST', ...withdraw }
  const run = (api, command, options) => fakeLive(api.runLive, command, options)
  const caseList = {
    'refused-twice': async (api) => {
      const proof = await run(api, 'recovery-e', { sequence: ['recovery-e', 'recovery-e'] })
      for (const result of proof.results) assert.match(result?.message ?? '', denied)
      assert.deepEqual(proof.calls, [])
      return proof
    },
    'refused-after-pass': async (api) => {
      for (const [gate, context] of [['g1', undefined], ['g2', (command) => command === 'g2' ? 'foreign' : undefined]]) {
        const proof = await run(api, gate, {
          sequence: [gate, 'recovery-e'], context, prepare: finishedG1,
          states: { [consoleName]: 'C1_UPGRADE', [producer]: 'P1_MANIFEST' },
        })
        assert.match(proof.results[0]?.message ?? '', /already exists|context, server or TLS mismatch/)
        assert.match(proof.results[1]?.message ?? '', denied)
        assert.deepEqual(proof.calls, [])
      }
    },
    'mid-g1-stop': async (api) => {
      const proof = await run(api, 'g1', { sequence: ['g1', 'recovery-e'], fail: 'C1_UPGRADE' })
      assert.match(proof.results[0]?.message ?? '', /operator command failed/)
      assert.equal(proof.results[1], undefined)
      assert.ok(artifacts(proof).includes('EMERGENCY_C_MANIFEST'))
    },
    'g2-revoked-cookie': async (api) => {
      const proof = await run(api, 'g2', { sequence: ['g2', 'recovery-e'], prepare: finishedG1,
        states: { [consoleName]: 'C1_UPGRADE', [producer]: 'P1_MANIFEST' },
        acceptedOldContext: (message, gate) => gate === 'G2-control' && message.expectation === 'rejected',
      })
      assert.match(proof.results[0]?.message ?? '', /STOP G2-control check failed/)
      assert.ok(proof.records['g2-control.json'].checks.some((check) => check.expectation === 'rejected'
        && check.records?.some((item) => item.cookieSent && item.status === 200)))
      assert.equal(proof.results[1], undefined)
      return proof
    },
    'g2-execution-stop-without-apply': async (api) => {
      const proof = await run(api, 'recovery-e', {
        prepare: (config) => {
          finishedG1(config)
          journalFixture(config, { gate: 'G2-control', id: '20000000-0000-4000-8000-000000000002',
            extra: { appliedThrough: 2, applies: [], checks: [{ action: 'probe', expectation: 'rejected', outcome: 'STOP' }] } })
        },
        states: { [consoleName]: 'C1_UPGRADE', [producer]: 'P1_MANIFEST' },
      })
      assert.equal(proof.result, undefined)
      assert.ok(artifacts(proof).includes('EMERGENCY_C_MANIFEST'))
    },
    'park-unavailable': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, browserFail: 'park' })
      assert.match(proof.result?.message ?? '', /remains withdrawn/)
      assert.equal(proof.records['re.json'].epochRejectionEvidence, 'INCONCLUSIVE')
      assert.equal(proof.changed[service], 'WITHDRAW')
    },
    'park-unavailable-old-accepted': async (api) => {
      const proof = await run(api, 'recovery-e', {
        ...authorizable, browserFail: 'park', acceptedOldContext: (message) => message.expectation === 'rejected',
      })
      assert.equal(proof.records['re.json'].epochRejectionEvidence, 'FAIL')
      assert.equal(proof.changed[service], 'WITHDRAW')
    },
    'colliding-reentry': async (api) => {
      const proof = await run(api, 'recovery-e', {
        states: { [producer]: 'P0_MANIFEST' },
        prepare: (config) => {
          provenance(config, 1, producer, 'P1_MANIFEST', 'P0_MANIFEST')
          provenance(config, 2, producer, 'P0_MANIFEST', 'P1_MANIFEST', 'attempt')
        },
      })
      assert.deepEqual(proof.calls.find((args) => args[4] === 'EMERGENCY_P_MANIFEST')?.slice(2, 4), ['P0_MANIFEST', 'P0_MANIFEST'])
      assert.equal(proof.result, undefined)
      return proof
    },
    'interrupted-console-reentry': async (api) => {
      const proof = await run(api, 'recovery-e', {
        states: { [consoleName]: 'EMERGENCY_C_MANIFEST', [producer]: 'P1_MANIFEST', ...withdraw },
        prepare: (config) => {
          provenance(config, 1, producer, 'P1_MANIFEST', 'EMERGENCY_P_MANIFEST')
          provenance(config, 2, consoleName, 'G0', 'EMERGENCY_C_MANIFEST', 'attempt')
        },
      })
      assert.deepEqual(proof.calls, [])
      assert.equal(proof.records['re.json'].epochRejectionEvidence, 'INCONCLUSIVE')
      assert.match(proof.result?.message ?? '', /remains withdrawn/)
      return proof
    },
    'ambiguous-attempt': async (api) => {
      const proof = await run(api, 'recovery-e', {
        prepare: (config) => {
          const { stateFingerprints } = config.objects['Deployment/' + consoleName]
          stateFingerprints.EMERGENCY_C_MANIFEST = stateFingerprints.G0
          provenance(config, 1, consoleName, 'G0', 'EMERGENCY_C_MANIFEST', 'attempt')
        },
      })
      assert.deepEqual(artifacts(proof), ['WITHDRAW'])
      assert.match(proof.result?.message ?? '', /provenance ambiguous.*ok-console/)
    },
    'unknown-distinct': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, failAfterApply: 'EMERGENCY_P_MANIFEST' })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'])
      assert.equal(proof.records['re.json'].serviceRecovery, 'FAIL')
    },
    'unknown-collision': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, states: { [producer]: 'P1_MANIFEST' }, failAfterApply: 'EMERGENCY_P_MANIFEST' })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST'])
      assert.match(proof.result?.message ?? '', /operator outcome unresolved/)
      assert.ok(!proof.journal.some((entry) => entry.kind === 'result' && entry.artifact === 'EMERGENCY_P_MANIFEST'))
    },
    'expiry-without-extension': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, configure: (config) => { config.windowEndsAt = windowTime(65) } })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST'])
      assert.match(proof.result?.message ?? '', /approved window has ended/)
      assert.ok(proof.notices.includes('WITHDRAW kept'))
      return proof
    },
    'expiry-with-extension': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable,
        configure: (config) => Object.assign(config, { windowEndsAt: windowTime(65), recoveryWindowEndsAt: windowTime(500), recoveryApprovalRef: 'OK-254#extension' }),
      })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE'])
      assert.equal(proof.records['re.json'].recoveryApprovalRef, 'OK-254#extension')
      assert.equal(proof.result, undefined)
      return proof
    },
    'extension-expired-before-console': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable,
        configure: (config) => Object.assign(config, { windowEndsAt: windowTime(45), recoveryWindowEndsAt: windowTime(85), recoveryApprovalRef: 'OK-254#extension' }),
      })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST'])
      assert.match(proof.result?.message ?? '', /approved window has ended/)
      assert.ok(proof.notices.includes('WITHDRAW kept'))
    },
    'expired-with-routed-selector': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable,
        configure: (config) => { config.windowEndsAt = windowTime(65) },
        onApply: (_config, artifact, changed) => { if (artifact === 'EMERGENCY_P_MANIFEST') changed[service] = 'ORIGINAL' },
      })
      assert.match(proof.result?.message ?? '', /approved window has ended/)
      assert.ok(proof.notices.includes('Observed selector: {"app":"producer"}'))
      assert.ok(!proof.notices.includes('WITHDRAW kept'))
      assert.deepEqual(proof.records['re.json'].observed[service], { app: 'producer' })
    },
    'abort-close-and-resume': async (api) => {
      const controller = new AbortController()
      const proof = await run(api, 'run', {
        sequence: ['run', 'close'], browserFail: 'live-tls',
        signalFor: (command) => command === 'run' ? controller.signal : undefined,
        sleep: (ms, signal) => {
          if (signal) { controller.abort(); signal.throwIfAborted() }
          return ms
        },
      })
      assert.match(proof.results[0]?.message ?? '', /fixture browser refusal/)
      assert.equal(proof.results[1], undefined)
      assert.deepEqual(proof.waits, [420000, 420000])
      const pending = proof.journal.find((entry) => entry.kind === 'close' && entry.outcome === 'PENDING')
      assert.equal(pending?.remainingMs, 420000)
      assert.ok(proof.journal.some((entry) => entry.kind === 'close' && entry.outcome === 'PASS'))
    },
    'withdraw-after-expiry': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, configure: (config) => { config.windowEndsAt = windowTime(0) } })
      assert.deepEqual(artifacts(proof), ['WITHDRAW'])
      assert.match(proof.result?.message ?? '', /approved window has ended/)
    },
    'producer-budget': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, applyElapsed: (artifact) => artifact === 'EMERGENCY_P_MANIFEST' ? 180001 : 20 })
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'])
      assert.equal(proof.records['re.json'].serviceRecovery, 'FAIL')
    },
    'admission-refused': async (api) => {
      const proof = await run(api, 'recovery-e', { ...authorizable, applyStatus: (artifact) => artifact === 'EMERGENCY_P_MANIFEST'
        ? { outcome: 'REFUSED', convergedAt: undefined, applyStartedAt: undefined } : undefined })
      assert.match(proof.result?.message ?? '', /operator admission refused/)
      assert.deepEqual(artifacts(proof), ['WITHDRAW', 'EMERGENCY_P_MANIFEST'])
    },
    'forward-resume': async (api) => {
      const proof = await run(api, 'g3', { resumeForward: true, states, prepare: forward })
      assert.equal(proof.result, undefined)
      assert.deepEqual(artifacts(proof), ['P1_MANIFEST', 'C1_FORWARD', 'WITHDRAW_RESTORE'])
      assert.deepEqual(proof.verifies[0].slice(1, 5), ['C0_ROLLBACK', 'P0_MANIFEST', 'WITHDRAW', 'post-apply'])
      assert.equal(proof.timeline[0], 'GO G3-forward')
      return proof
    },
    'forward-unhealthy': async (api) => {
      const proof = await run(api, 'g3', { resumeForward: true, states, prepare: forward, verify: () => 'fail' })
      assert.match(proof.result?.message ?? '', /verification failed.*Use Recovery E/)
      assert.deepEqual(proof.calls, [])
    },
    'forward-routed': async (api) => {
      const proof = await run(api, 'g3', { resumeForward: true, states: { ...states, [service]: 'ORIGINAL' }, prepare: forward })
      assert.match(proof.result?.message ?? '', /resume requires withdrawal.*Use Recovery E/)
      assert.deepEqual(proof.calls, [])
    },
    'forward-no-stop': async (api) => {
      const proof = await run(api, 'g3', { resumeForward: true, states, predecessor: 'G2-control' })
      assert.match(proof.result?.message ?? '', /same-window G3-rollback execution STOP/)
      assert.deepEqual(proof.calls, [])
    },
  }
  return caseList
}
