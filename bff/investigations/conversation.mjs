// WP15 conversation controls shared by the standalone worker boundary and the Helm BFF.
// Ownership, approval, model admission and result binding stay with the caller.
export const MAX_TURNS = 20

export function validQuestion(text) {
  return typeof text === 'string' && text.length <= 500 && Boolean(text.trim()) &&
    !/[\p{Cc}\uFFFD]/u.test(text)
}

export function remaining(turn, now = Date.now(), clock = performance.now()) {
  if (now < turn.started || clock < turn.clock) return 0
  return Math.min(turn.expires - now, turn.expires - turn.started - (clock - turn.clock))
}

export function arm(turn, expiry, retire, now = Date.now(), clock = performance.now()) {
  clearTimeout(turn.timer)
  turn.expires = Math.min(expiry, turn.ends)
  turn.timer = setTimeout(() => retire(turn), Math.max(0, remaining(turn, now, clock)))
  turn.timer.unref()
}

export function canFollow(turn, limit = MAX_TURNS) {
  return turn.state === 'observed' && !turn.busy && turn.count < limit
}

// Consume the nonce synchronously, before any async authorization or model work.
export function consumeDecision(turn, nonce) {
  if (turn.busy || turn.state !== 'pending' || !turn.nonce || turn.nonce !== nonce) return false
  turn.state = 'deciding'
  delete turn.nonce
  return true
}
