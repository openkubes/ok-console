import assert from 'node:assert/strict'

const producer = 'observed-state-producer'
const consoleName = 'ok-console'
const service = producer + '-service'
const recovery = { recoveryAuthorized: true }
const restore = 'WITHDRAW_RESTORE'
const firstApply = 'P1_MANIFEST'
const hUndo = 'Follow the H undo on abort if H released ownership.'
const callArtifacts = ({ calls }) => calls.map((args) => args[4])
const refusal = { outcome: 'REFUSED', applyStartedAt: undefined, convergedAt: undefined }
const at = (ms) => new Date(1800000000000 + ms).toISOString()

export function roundThreeCases(fakeLive, journalFixture) {
  const run = (api, command, options) => fakeLive(api.runLive, command, options)

  const refuseG1 = (artifact, interrupt = false) => async (api) => {
    const controller = new AbortController()
    const proof = await run(api, 'g1', {
      sequence: ['g1', 'recovery-e'],
      applyStatus: (name) => name === artifact ? refusal : undefined,
      failAfterApply: artifact,
      signalFor: (command) => command === 'g1' ? controller.signal : undefined,
      afterApply: (name) => { if (interrupt && name === artifact) controller.abort() },
    })
    const first = artifact === firstApply
    assert.ok(proof.results[0])
    assert.equal(proof.records['g1.json'].g1Started, !first)
    assert.ok(proof.journal.some((record) => record.kind === 'result' && record.artifact === artifact && record.outcome === 'REFUSED'))
    if (first) {
      assert.match(proof.results[1]?.message ?? '', /requires a recorded STOP/)
      assert.deepEqual(callArtifacts(proof), [firstApply])
      assert.deepEqual(proof.notices.filter((line) => line.startsWith('STOP G1.')), ['STOP G1. ' + hUndo])
    } else {
      assert.equal(proof.results[1], undefined)
      assert.deepEqual(callArtifacts(proof), [firstApply, artifact, 'WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', restore])
      assert.ok(proof.notices.includes('STOP G1. Stop and use Recovery E.'))
    }
    return proof
  }

  const unresolved = (options) => async (api) => {
    const proof = await run(api, 'g1', { sequence: ['g1', 'recovery-e'], ...options })
    assert.ok(proof.results[0])
    const attempt = proof.journal.find((entry) => entry.kind === 'attempt' && entry.gate === 'G1')
    assert.ok(attempt)
    assert.ok(!proof.journal.some((entry) => entry.kind === 'result' && entry.id === attempt.id))
    assert.equal(proof.records['g1.json'].g1Started, true)
    assert.ok(proof.notices.includes('STOP G1. Stop and use Recovery E.'))
    assert.equal(proof.results[1], undefined)
    assert.ok(callArtifacts(proof).includes('EMERGENCY_C_MANIFEST'))
  }

  const provenance = (config, order, object, from, to, kind = 'result', id = String(order)) => journalFixture(config, {
    kind, id: '10000000-0000-4000-8000-' + id.padStart(12, '0'),
    extra: { order, object, from, to, artifact: to },
  })
  const forward = (config, appliedThrough) => {
    journalFixture(config, { gate: 'G2-control', outcome: 'PASS' })
    journalFixture(config, { gate: 'G3-rollback', id: '20000000-0000-4000-8000-000000000001',
      extra: { gateOrder: 2, appliedThrough } })
    provenance(config, 1, producer, 'P1_MANIFEST', 'P0_MANIFEST')
    provenance(config, 2, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK')
  }
  const later = (config, gate, extra) => journalFixture(config, {
    gate, id: '20000000-0000-4000-8000-000000000002', extra: { gateOrder: 3, appliedThrough: 2, ...extra },
  })
  const forwardStates = { [consoleName]: 'C0_ROLLBACK', [producer]: 'P0_MANIFEST', [service]: 'WITHDRAW' }
  const deniedResume = (prepare, options = {}, message = /resume.*Use Recovery E/) => async (api) => {
    const proof = await run(api, 'g3', { resumeForward: true, states: forwardStates, prepare, ...options })
    assert.match(proof.result?.message ?? '', message)
    assert.deepEqual(proof.calls, [])
    const refusals = proof.journal.filter((entry) => entry.kind === 'gate' && entry.gate === 'G3-forward' && !entry.approval)
    assert.ok(refusals.some((entry) => entry.outcome === 'STOP'))
    return proof
  }

  const validatorCases = {
    'pair-withdrawn': () => {
      let injected = false
      return {
        onRead: (object, activity) => {
          if (injected || object !== 'deployment/ok-console' || !activity.includes('probe:rejected')) return
          injected = true
          throw new Error('fixture pre-restore deployment read failed')
        },
      }
    },
    health: () => ({ browserFail: 'live-health' }),
    'fresh-login': () => ({ browserFailure: (message, state) => message.action === 'fresh-login' && state[consoleName] === 'EMERGENCY_C_MANIFEST' }),
    verify: () => ({ verify: (args) => args[4] === 'pre-restore' ? 'fail' : 'pass' }),
  }
  const rejected = (proof, verdict) => {
    assert.match(proof.result?.message ?? '', /remains withdrawn/)
    assert.equal(proof.records['re.json'].epochRejectionEvidence, verdict)
    assert.equal(proof.changed[service], 'WITHDRAW')
    assert.ok(!callArtifacts(proof).includes(restore))
  }

  const result = {
    'refused-first': refuseG1(firstApply),
    'refused-after-producer': refuseG1('C1_UPGRADE'),
    'refused-with-interrupt': refuseG1(firstApply, true),
    'missing-status-restart': unresolved({ skipStatus: (name) => name === firstApply }),
    'malformed-refused-restart': unresolved({ malformedStatus: firstApply, applyStatus: (name) => name === firstApply ? refusal : undefined }),
    'foreign-refusal-id-restart': unresolved({ applyStatus: (name) => name === firstApply ? { ...refusal, invocationId: 'foreign' } : undefined }),
    'foreign-refusal-artifact-restart': unresolved({ applyStatus: (name) => name === firstApply ? { ...refusal, artifact: 'C1_UPGRADE' } : undefined }),
    'interrupted-attempt-restart': unresolved({ interrupt: firstApply }),
    'attempt-only-crash-boundary': async (api) => {
      const proof = await run(api, 'recovery-e', {
        prepare: (config) => journalFixture(config, { kind: 'attempt' }),
      })
      assert.equal(proof.result, undefined)
      assert.equal(callArtifacts(proof)[0], 'WITHDRAW')
      assert.ok(callArtifacts(proof).includes('EMERGENCY_C_MANIFEST'))
    },
    'not-invoked-restart': async (api) => {
      const proof = await run(api, 'g1', {
        sequence: ['g1', 'recovery-e'], configure: (config) => { config.windowEndsAt = at(3000) },
        onNotice: (line, _get, set) => { if (line.startsWith('attempt-')) set(3000) },
      })
      assert.match(proof.results[0]?.message ?? '', /approved window has ended/)
      assert.match(proof.results[1]?.message ?? '', /requires a recorded STOP/)
      assert.equal(proof.records['g1.json'].g1Started, false)
      assert.equal(proof.records['re.json'].g1Started, false)
      assert.ok(proof.notices.includes('STOP G1. ' + hUndo))
      assert.deepEqual(proof.calls, [])
      assert.ok(proof.journal.some((entry) => entry.kind === 'result' && entry.outcome === 'NOT_INVOKED'))
    },
    'recovery-verify-before-restore': async (api) => {
      const proof = await run(api, 'recovery-e', recovery)
      assert.equal(proof.result, undefined)
      assert.equal(proof.verifies.at(-1)?.[4], 'pre-restore')
      const index = proof.activity.indexOf('verify:pre-restore')
      assert.ok(index > proof.activity.indexOf('apply:EMERGENCY_C_MANIFEST'))
      assert.ok(index < proof.activity.indexOf('apply:' + restore))
    },
    'later-forward-stop': deniedResume((config) => { forward(config, 2); later(config, 'G3-forward') }),
    'later-recovery-stop': deniedResume((config) => {
      forward(config, 2)
      later(config, 'RE', { appliedThrough: 4 })
      provenance(config, 3, producer, 'P0_MANIFEST', 'EMERGENCY_P_MANIFEST')
      provenance(config, 4, consoleName, 'C0_ROLLBACK', 'EMERGENCY_C_MANIFEST')
    }, { states: { [consoleName]: 'EMERGENCY_C_MANIFEST', [producer]: 'EMERGENCY_P_MANIFEST', [service]: 'WITHDRAW' } }),
    'later-preflight-stop': deniedResume((config) => {
      forward(config, 2)
      later(config, 'G3-forward', { approval: undefined, executionStarted: undefined })
    }),
    'gate-order-tie': deniedResume((config) => { forward(config, 2); later(config, 'RE', { gateOrder: 2 }) }),
    'legacy-gate-record': deniedResume((config) => { forward(config, 2); later(config, 'RE', { gateOrder: undefined }) }),
    'dry-resume': deniedResume((config) => forward(config, 2), { noApply: true }),
    'newer-unresolved-attempt-only': deniedResume((config) => {
      forward(config, 2)
      provenance(config, 3, consoleName, 'C0_ROLLBACK', 'C1_FORWARD', 'attempt')
    }),
    'newer-attempt-only': deniedResume((config) => {
      forward(config, 2)
      // A resolved attempt still counts when its order is above the rollback STOP.
      provenance(config, 3, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK', 'attempt', '2')
    }),
    'newer-result-only': deniedResume((config) => {
      forward(config, 2)
      provenance(config, 3, consoleName, 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK')
    }),
    'equal-apply-order': async (api) => {
      const proof = await run(api, 'g3', { resumeForward: true, states: forwardStates, prepare: (config) => forward(config, 2) })
      assert.equal(proof.result, undefined)
      assert.deepEqual(callArtifacts(proof), ['P1_MANIFEST', 'C1_FORWARD', restore])
      assert.deepEqual(proof.journal.filter(({ kind }) => kind === 'gate').map(({ gateOrder }) => gateOrder).sort(), [1, 2, 3, 4])
    },
    'preflight-gate-order': async (api) => {
      const proof = await run(api, 'g3', {
        resumeForward: true, states: forwardStates, sequence: ['g3', 'g3'],
        prepare: (config) => forward(config, 2), context: 'fixture-wrong-context',
      })
      assert.deepEqual(proof.journal.filter(({ kind }) => kind === 'gate').map(({ gateOrder }) => gateOrder).sort(), [1, 2, 3, 4])
      assert.deepEqual(proof.calls, [])
    },
    'missing-old-context': async (api) => {
      const proof = await run(api, 'recovery-e', {
        ...recovery, browserFailure: (message, states) => message.action === 'fresh-login' && states[consoleName] === 'G0',
      })
      assert.ok(proof.records['re.json'].checks.some((check) => check.action === 'resume' && check.outcome === 'PASS'))
      rejected(proof, 'INCONCLUSIVE')
    },
    'old-context-withdrawn-check-failed': async (api) => {
      const proof = await run(api, 'recovery-e', {
        ...recovery, browserFailure: (message) => message.expectation === 'withdrawn',
      })
      assert.ok(proof.records['re.json'].checks.some((check) => check.expectation === 'rejected' && check.outcome === 'PASS'))
      rejected(proof, 'INCONCLUSIVE')
    },
    'old-context-accepted': async (api) => {
      const proof = await run(api, 'recovery-e', { ...recovery, acceptedOldContext: (message) => message.expectation === 'rejected' })
      rejected(proof, 'FAIL')
    },
    'bootstrap-reentry-old-context-missing': async (api) => {
      const proof = await run(api, 'recovery-e', {
        ...recovery, recovery: 'bootstrap',
        states: { [consoleName]: 'recovery/bootstrap-deployment', [producer]: 'EMERGENCY_P_MANIFEST', [service]: 'WITHDRAW' },
      })
      assert.deepEqual(callArtifacts(proof), ['recovery/post-recovery-deployment'])
      assert.equal(proof.timeline.filter((event) => event === 'fresh-login').length, 1)
      assert.ok(!proof.timeline.includes('probe:rejected'))
      rejected(proof, 'INCONCLUSIVE')
    },
  }

  for (const [action, options] of Object.entries(validatorCases)) {
    result['pre-restore-' + action] = async (api) => {
      const proof = await run(api, 'recovery-e', { ...recovery, ...options() })
      rejected(proof, 'PASS')
      assert.equal(proof.records['re.json'].serviceRecovery, 'FAIL')
      assert.ok(proof.records['re.json'].checks.some((check) => check.action === 'pre-restore-' + action && check.outcome === 'FAIL'))
    }
  }

  for (const [name, value] of Object.entries({ missing: undefined, negative: -1, fractional: 2.5, 'wrong-type': '2', unsafe: Number.MAX_SAFE_INTEGER + 1 })) {
    result['applied-through-' + name] = deniedResume((config) => forward(config, value), {}, /valid appliedThrough.*Use Recovery E/)
  }

  const restoreFailures = {
    exit: [{ failAfterApply: restore }, /operator command failed/],
    invalid: [{ malformedStatus: restore }, /invalid apply status/],
    missing: [{ skipStatus: (name) => name === restore }, /invalid apply status/],
    budget: [{ applyElapsed: (name) => name === restore ? 120001 : 20 }, /apply budget exceeded/],
    stale: [() => {
      let previousId
      return { applyStatus: (name, _time, data) => {
        if (name === 'EMERGENCY_C_MANIFEST') previousId = data.invocationId
        if (name === restore) return { invocationId: previousId }
      } }
    }, /invalid apply status/],
    refused: [{ applyStatus: (name) => name === restore ? refusal : undefined }, /operator admission refused/],
    'view-deadline': [{ browserElapsed: (message, activity) => {
      const restored = activity.indexOf('apply:' + restore)
      return restored >= 0 && message.expectation === 'valid'
        && activity.slice(restored).filter((event) => event === 'probe:valid').length === 2 ? 120000 : 0
    } }, /restore exceeded 120 seconds/],
  }
  for (const [failure, [options, message]] of Object.entries(restoreFailures)) {
    const readbacks = failure === 'refused' ? ['WITHDRAW'] : ['stale', 'view-deadline'].includes(failure) ? ['ORIGINAL'] : ['ORIGINAL', 'WITHDRAW', 'unknown']
    for (const selector of readbacks) {
      result['restore-' + failure + '-' + selector.toLowerCase()] = async (api) => {
        const proof = await run(api, 'recovery-e', {
          ...recovery, ...(typeof options === 'function' ? options() : options), restoreReadback: selector,
        })
        assert.match(proof.result?.message ?? '', message)
        assert.equal(proof.records['re.json'].outcome, 'STOP')
        assert.equal(proof.records['re.json'].applyOutcome, 'FAIL')
        assert.equal(proof.records['re.json'].serviceRecovery, 'FAIL')
        assert.equal(callArtifacts(proof).at(-1), restore)
        assert.equal(proof.notices.includes('WITHDRAW kept'), selector === 'WITHDRAW')
        const seen = { ORIGINAL: { app: 'producer' }, WITHDRAW: { fault: 'unavailable' }, unknown: 'unknown' }[selector]
        assert.deepEqual(proof.records['re.json'].observed[service], seen)
        if (selector !== 'WITHDRAW') assert.ok(proof.notices.includes('Observed selector: ' + (selector === 'unknown' ? selector : JSON.stringify(seen))))
        return proof
      }
    }
  }
  return result
}
