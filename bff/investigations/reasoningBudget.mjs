// Functional UI receives only these coarse states. Other profiles retain their existing error envelope.
export class ReasoningFailure extends Error {
  constructor(state = 'provider_unavailable') {
    super('Reasoning unavailable.')
    this.state = state
  }
}

const WINDOW_MS = 60_000
const MAX_DIRECT_ACTIVE = 2
const MAX_LOCAL_ACTIVE = 4
const MAX_SUBJECT_REQUESTS = 8
const MAX_DIRECT_REQUESTS = 24

// Keep actual adapter work counted until it settles, independently of the HTTP request deadline.
export const createReasoningBudget = ({ reasoning, direct, now = () => performance.now() }) => {
  let active = 0
  let windowEnds = 0
  let dispatched = 0
  const activeSubjects = new Set()
  const requestsBySubject = new Map()

  return async (input, execution, subject) => {
    const limit = direct ? MAX_DIRECT_ACTIVE : MAX_LOCAL_ACTIVE
    if (execution.signal.aborted || now() >= execution.deadline) throw new ReasoningFailure('timeout')
    if (active >= limit) throw new ReasoningFailure('busy')
    if (direct) {
      const time = now()
      if (time >= windowEnds) {
        windowEnds = time + WINDOW_MS
        dispatched = 0
        requestsBySubject.clear()
      }
      const previous = requestsBySubject.get(subject) ?? 0
      if (!subject || activeSubjects.has(subject) || previous >= MAX_SUBJECT_REQUESTS || dispatched >= MAX_DIRECT_REQUESTS) {
        throw new ReasoningFailure('busy')
      }
      dispatched += 1
      requestsBySubject.set(subject, previous + 1)
      activeSubjects.add(subject)
    }

    active += 1
    try {
      return await reasoning.reason(input, execution)
    } finally {
      active -= 1
      if (direct) activeSubjects.delete(subject)
    }
  }
}
