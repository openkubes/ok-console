import { afterEach, describe, expect, it } from 'vitest'
import { askRecommended, consumeAskRecommendation, offerAskRecommendation } from './askRecommendation'

const route = '#/gitops-skills/troubleshooting'
const skill = 'kubernetes.troubleshooting'
const go = (hash: string) => {
  window.location.hash = hash
  window.dispatchEvent(new HashChangeEvent('hashchange'))
}

describe('Ask recommendation provenance', () => {
  afterEach(() => { consumeAskRecommendation(); go('') })

  it('never attributes direct navigation, a bookmark or an edited fragment', () => {
    go(route)
    expect(askRecommended(skill)).toBe(false)
    go(route + '?from=ask')
    expect(askRecommended(skill)).toBe(false)
  })

  it('attributes only the route an actual recommendation opened, for that skill', () => {
    go('#/okai/ask')
    offerAskRecommendation(skill, route)
    go(route)
    expect(askRecommended(skill)).toBe(true)
    expect(askRecommended('other.skill')).toBe(false)
  })

  it('ends after one recommended run', () => {
    offerAskRecommendation(skill, route)
    go(route)
    consumeAskRecommendation()
    expect(askRecommended(skill)).toBe(false)
  })

  it('ends when the page leaves the route, so a later visit is manual', () => {
    offerAskRecommendation(skill, route)
    go(route)
    go('#/evidence')
    go(route)
    expect(askRecommended(skill)).toBe(false)
  })
})
