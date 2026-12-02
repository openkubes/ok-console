// @vitest-environment node
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const gateSource = source('./ok170-gates.mjs')
const builderSource = source('./build-ok170-g0-package.mjs')

function section(text: string, start: string, end: string) {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from + start.length)
  expect(from).toBeGreaterThanOrEqual(0)
  expect(to).toBeGreaterThan(from)
  return text.slice(from, to)
}

// Execute the actual token implementations and their parser dependencies
// without entering either CLI or reaching kubectl.
const gateToken = new Function(`
  ${section(gateSource, 'class GateError', 'const string =')}
  ${section(gateSource, 'function json(', 'function file(')}
  ${section(gateSource, 'function token(', 'function fields(')}
  return token
`)()
const isRecord = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value)
const builderToken = new Function('isRecord', `
  ${section(builderSource, 'const sortedJson', 'async function readJson(')}
  ${section(builderSource, 'function canonicalToken(', 'function selectedPaths(')}
  return canonicalToken
`)(isRecord)

const cases = [
  'f:spec', 'f:', 'k:{"b":1,"a":{"d":[{"z":1,"y":2}],"c":2}}',
  'k:{}', 'k:[]', 'k:1', 'k:null', 'k:{"a":1', 'v:1', 'v:"x"', 'v:{', 'v:',
  'i:0', 'i:01', 'i:-1', 'i:a', 'i:0\n', 'f:\n', 'f:a\n', 'x:a', 5, null,
  'k:{"__proto__":{"a":1}}', 'k:{"__proto__":1}', 'v:NaN', 'k:{"a":1,"a":2}',
  'f:spec.selector', 'i:99999999999999999999', 'k:  {"a":1} ', 'v: 1 ', 'k:{"a":1}\n', '.', 'f:.',
]

function verdict(parse: (token: unknown) => string, token: unknown) {
  try { return { token: parse(token) } } catch { return { rejected: true } }
}

it.each(cases.map((token) => [token]))('matches builder and gate token handling for %j', (token) => {
  expect(verdict(builderToken, token)).toEqual(verdict(gateToken, token))
})

it('exercises both parsers through canonicalization and rejection', () => {
  for (const parse of [builderToken, gateToken]) {
    expect(verdict(parse, 'k:{"z":1,"a":2}')).toEqual({ token: 'k:{"a":2,"z":1}' })
    expect(verdict(parse, 'k:[]')).toEqual({ rejected: true })
  }
})
