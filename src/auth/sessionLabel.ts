import type { PrototypeSession } from './AuthEntry'

export type SessionLabelContext = {
  /** Public demo build: no personal identity is shown. */
  simulated: boolean
  /** Explicit fixture build whose OIDC sign-in is a recorded demo identity, not a federated operator. */
  fixtureIdentity: boolean
}

// Presentation only: names how the current session was established. Feature availability
// (for example Ask OKAI) never changes it; authority stays with the BFF.
export function sessionMethodLabel(session: Pick<PrototypeSession, 'method' | 'exceptionalMethod'>, context: SessionLabelContext): string {
  if (context.simulated) return 'Simulated Session'
  if (session.method === 'oidc') return context.fixtureIdentity ? 'Fixture identity' : 'Federated identity'
  if (session.exceptionalMethod === 'Bootstrap') return 'Bootstrap session'
  if (session.exceptionalMethod === 'BreakGlass') return 'Break-glass session'
  return 'Local session'
}
