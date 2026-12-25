/** Why a kind has no figure: it was not released to the session, the Producer may not list it, or it is not reported. */
export const NOT_RELEASED: Record<string, string> = {
  withheld: 'Not released to this session', forbidden: 'The Producer may not list these', unavailable: 'Not reported by this cluster',
}
/** A count, "—" when unknown, "+" when the inventory reached its bound. */
export const figure = (value: number | null, atLeast = false) => value === null ? '—' : `${value}${atLeast ? '+' : ''}`
