// "Suggested by Ask" provenance (Codex reviews of e277ba2 and 4fb426a). A URL cannot prove that Ask recommended a skill,
// so the attribution comes only from an actual Ask recommendation: a plain click on the link of an Ask message that
// carries the suggestion, which navigates this tab to the skill. The recommendation is handed over in memory. Nothing
// is stored or put in the URL.
// - It is armed only after this tab has actually navigated to the route. A modified click (new tab or window, download),
//   a canceled click, or a click on the route already shown arms nothing, and an unarmed offer ends at once.
// - It ends when the page leaves that route, after one recommended run, or when the session changes.
// A reload, a bookmark, a typed or edited fragment, or a later visit carries no recommendation, so the run stays Manual.
// Authorization is identical for both origins; the value is client-reported context only.
type Pending = { skill: string, route: string, armed: boolean }
let pending: Pending | null = null

function leave() {
  if (pending && window.location.hash !== pending.route) endAskRecommendation()
}

/** Ends any recommendation handoff (also on session change). */
export function endAskRecommendation() {
  pending = null
  window.removeEventListener('hashchange', leave)
}

export type LinkClick = { button: number, metaKey: boolean, ctrlKey: boolean, shiftKey: boolean, altKey: boolean, defaultPrevented: boolean }

/** The Ask recommendation link's click handler. Only the link's own same-tab navigation arms the handoff. */
export function offerAskRecommendation(skill: string, route: string, click: LinkClick) {
  endAskRecommendation()
  const plain = click.button === 0 && !click.metaKey && !click.ctrlKey && !click.shiftKey && !click.altKey
  if (!plain || click.defaultPrevented || window.location.hash === route) return
  const offer: Pending = { skill, route, armed: false }
  pending = offer
  window.addEventListener('hashchange', leave)
  // The link updates location.hash synchronously after its click handlers, before this timer runs. If this tab did not
  // navigate (canceled or abandoned), the offer ends and nothing is attributed later.
  window.setTimeout(() => {
    if (pending !== offer) return
    if (window.location.hash === route) offer.armed = true
    else endAskRecommendation()
  }, 0)
}

/** Pure read, safe during render: true only while an Ask recommendation for this skill opened the current route. */
export const askRecommended = (skill: string) =>
  pending !== null && pending.armed && pending.skill === skill && window.location.hash === pending.route

/** One recommended run per recommendation. */
export const consumeAskRecommendation = endAskRecommendation
