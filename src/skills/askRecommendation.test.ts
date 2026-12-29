import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askRecommended, consumeAskRecommendation, endAskRecommendation, offerAskRecommendation, type LinkClick } from './askRecommendation'

const route = '#/gitops-skills/troubleshooting'
const skill = 'kubernetes.troubleshooting'
const plain: LinkClick = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false }
const go = (hash: string) => {
  window.location.hash = hash
  window.dispatchEvent(new HashChangeEvent('hashchange'))
}
// A real link click: the handler runs, then the same-tab navigation updates the hash, then timers run.
const follow = (click: LinkClick = plain, navigates = true) => {
  offerAskRecommendation(skill, route, click)
  if (navigates) go(route)
  vi.runAllTimers()
}

describe('Ask recommendation provenance', () => {
  beforeEach(() => { vi.useFakeTimers(); go('#/okai/ask') })
  afterEach(() => { endAskRecommendation(); go(''); vi.useRealTimers() })

  it('never attributes direct navigation, a bookmark or an edited fragment', () => {
    go(route)
    expect(askRecommended(skill)).toBe(false)
    go(route + '?from=ask')
    expect(askRecommended(skill)).toBe(false)
  })

  it('attributes only the route an actual same-tab recommendation opened, for that skill', () => {
    follow()
    expect(askRecommended(skill)).toBe(true)
    expect(askRecommended('other.skill')).toBe(false)
  })

  it('is not armed before the navigation happened', () => {
    offerAskRecommendation(skill, route, plain)
    go(route)
    expect(askRecommended(skill)).toBe(false)
    vi.runAllTimers()
    expect(askRecommended(skill)).toBe(true)
  })

  it.each([
    ['Cmd-click', { metaKey: true }], ['Ctrl-click', { ctrlKey: true }], ['Shift-click', { shiftKey: true }],
    ['Alt-click', { altKey: true }], ['middle click', { button: 1 }], ['canceled click', { defaultPrevented: true }],
  ])('a %s arms nothing, so typing the route in the original tab stays manual', (_, change) => {
    follow({ ...plain, ...change }, false)
    go(route)
    expect(askRecommended(skill)).toBe(false)
  })

  it('an abandoned navigation ends the offer, so a later manual visit stays manual', () => {
    follow(plain, false)
    go(route)
    expect(askRecommended(skill)).toBe(false)
  })

  it('a modified click clears an earlier unused recommendation', () => {
    offerAskRecommendation(skill, route, plain)
    follow({ ...plain, metaKey: true }, false)
    go(route)
    expect(askRecommended(skill)).toBe(false)
  })

  it('ends after one recommended run', () => {
    follow()
    consumeAskRecommendation()
    expect(askRecommended(skill)).toBe(false)
  })

  it('ends when the page leaves the route, so a later visit is manual', () => {
    follow()
    go('#/evidence')
    go(route)
    expect(askRecommended(skill)).toBe(false)
  })

  it('ends on session change', () => {
    follow()
    endAskRecommendation()
    expect(askRecommended(skill)).toBe(false)
  })
})
