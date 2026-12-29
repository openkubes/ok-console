// "Suggested by Ask" provenance (Codex review 2). A URL cannot prove that Ask recommended a skill, so the attribution
// comes only from an actual Ask recommendation: clicking the link on an Ask message that carries the suggestion hands it
// over here, in memory. Nothing is stored or put in the URL. A reload, a bookmark, a typed or edited fragment, or a later
// visit carries no recommendation, so the run stays Manual. The handoff ends when the page leaves the route it opened or
// after one recommended run. Authorization is identical for both origins; the value is client-reported context only.
let pending: { skill: string, route: string } | null = null

const end = () => {
  pending = null
  window.removeEventListener('hashchange', leave)
}

function leave() {
  if (pending && window.location.hash !== pending.route) end()
}

/** Called from the Ask recommendation link's click handler, before the navigation it starts. */
export function offerAskRecommendation(skill: string, route: string) {
  end()
  pending = { skill, route }
  window.addEventListener('hashchange', leave)
}

/** Pure read, safe during render: true only while an Ask recommendation for this skill opened the current route. */
export const askRecommended = (skill: string) =>
  pending !== null && pending.skill === skill && window.location.hash === pending.route

/** One recommended run per recommendation. */
export const consumeAskRecommendation = end
