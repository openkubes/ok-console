import { describe, expect, it } from 'vitest'
import { promptKey } from './localIdentityTransport.mjs'

const type = (keys: Array<[string | undefined, Record<string, unknown>]>) =>
  keys.reduce<{ input: string; done?: boolean; cancel?: boolean }>((state, [text, key]) => state.done || state.cancel ? state : promptKey(state.input, text, key), { input: '' })

describe('protected prompt keys', () => {
  it('submits on carriage return and on line feed', () => {
    expect(type([['a', { name: 'a' }], ['\r', { name: 'return' }]])).toEqual({ input: 'a', done: true })
    expect(type([['a', { name: 'a' }], ['\n', { name: 'enter' }]])).toEqual({ input: 'a', done: true })
  })

  it('never submits an empty answer, so a buffered Enter cannot skip the username prompt', () => {
    expect(type([['\r', { name: 'return' }], ['\n', { name: 'enter' }]])).toEqual({ input: '', done: false })
    expect(type([['\r', { name: 'return' }], ['a', { name: 'a' }], ['r', { name: 'r' }], ['\r', { name: 'return' }]]))
      .toEqual({ input: 'ar', done: true })
  })

  it('keeps backspace, control-character filtering, the byte limit and Ctrl-C', () => {
    expect(type([['a', { name: 'a' }], ['b', { name: 'b' }], [undefined, { name: 'backspace' }]]).input).toBe('a')
    expect(type([['\x1b[200~', { name: 'paste-start' }], ['x', { name: 'x' }]]).input).toBe('x')
    expect(promptKey('a'.repeat(256), 'b', { name: 'b' }).input).toHaveLength(256)
    expect(promptKey('secret', 'c', { name: 'c', ctrl: true })).toEqual({ input: '', cancel: true })
  })
})
