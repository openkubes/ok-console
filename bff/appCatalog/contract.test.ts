// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { AppContractError, validateApp } from './contract.mjs'
import { parseYamlSubset, YamlSubsetError } from './yamlSubset.mjs'

describe('openkubes-app.yaml YAML subset', () => {
  it('reads block maps, lists, flow collections, quotes and comments; types only true, false and null', () => {
    expect(parseYamlSubset(`# comment
a: 1
b: "two: 2" # trailing
c: 'it''s'
d: [x, "y z"]
e: { k: v, n: 3 }
f:
  - one
  - two
g:
  h: true
  i: null
  j: no
`)).toEqual({ a: '1', b: 'two: 2', c: "it's", d: ['x', 'y z'], e: { k: 'v', n: '3' }, f: ['one', 'two'], g: { h: true, i: null, j: 'no' } })
  })

  it.each([
    ['a: &x 1\nb: *x\n', 'anchors'],
    ['a: !!str 1\n', 'anchors'],
    ['a: |\n  text\n', 'block scalars'],
    ['a: 1\na: 2\n', 'appears twice'],
    ['a:\n\tb: 1\n', 'tabs'],
    ['__proto__: 1\n', 'not allowed'],
    ['a: [b, [c]]\n', 'nested collections'],
    ['a: "open\n', 'not closed'],
    ['? complex\n: key\n', 'complex keys'],
    ['a: b: c\n', 'quote values'],
  ])('refuses %j (%s)', (source, message) => {
    expect(() => parseYamlSubset(source)).toThrowError(YamlSubsetError)
    expect(() => parseYamlSubset(source)).toThrowError(new RegExp(message))
  })

  it('bounds size and depth', () => {
    expect(() => parseYamlSubset('a: b\n'.repeat(20_000))).toThrowError(/larger than/)
    const deep = Array.from({ length: 10 }, (_, i) => `${'  '.repeat(i)}k${i}:`).join('\n') + ' v\n'
    expect(() => parseYamlSubset(deep)).toThrowError(/too deep/)
  })
})

const base = () => ({
  apiVersion: 'catalog.openkubes.io/v0alpha1', kind: 'App',
  metadata: { name: 'demo', title: 'Demo', description: 'A demo.', categories: ['tools'] },
  spec: {
    chart: { external: { repository: 'https://charts.example.test', name: 'demo', version: '1.2.3', digest: `sha256:${'a'.repeat(64)}` } },
    values: ['values.yaml'],
    environments: { dev: ['values-dev.yaml'] },
    install: { releaseName: 'demo', namespace: 'selectable', scope: 'Namespaced' },
  },
})
const files = new Set(['apps/demo/values.yaml', 'apps/demo/values-dev.yaml', 'apps/demo/chart/Chart.yaml'])
const validate = (document: unknown) => validateApp(document, { dir: 'apps/demo', exists: (path: string) => files.has(path) })
const problems = (document: unknown) => {
  try { validate(document); return [] } catch (error) {
    expect(error).toBeInstanceOf(AppContractError)
    return (error as AppContractError).problems as string[]
  }
}

describe('App contract catalog.openkubes.io/v0alpha1', () => {
  it('accepts a pinned external chart and normalizes it', () => {
    const app = validate(base())
    expect(app.spec.chart).toEqual({ kind: 'external', repository: 'https://charts.example.test', name: 'demo', version: '1.2.3', digest: `sha256:${'a'.repeat(64)}` })
    expect(app.spec.values).toEqual(['apps/demo/values.yaml'])
    expect(Object.keys(app.spec.environments)).toEqual(['dev'])
  })

  it('accepts a local chart only with its Chart.yaml at the commit', () => {
    const local = base()
    local.spec.chart = { local: { path: 'chart' } } as never
    expect(validate(local).spec.chart).toEqual({ kind: 'local', path: 'apps/demo/chart' })
    local.spec.chart = { local: { path: 'missing' } } as never
    expect(problems(local)).toEqual(['spec.chart.local.path: missing/Chart.yaml does not exist at this commit'])
  })

  it('requires a digest and an exact version for external charts', () => {
    const doc = base()
    delete (doc.spec.chart.external as { digest?: string }).digest
    doc.spec.chart.external.version = '^1.2'
    expect(problems(doc)).toEqual(expect.arrayContaining([
      'spec.chart.external.digest is required: external charts must be pinned by digest',
      'spec.chart.external.version must be an exact version',
    ]))
  })

  it.each([
    ['metadata.name must equal the directory name', (d: ReturnType<typeof base>) => { d.metadata.name = 'other' }],
    ['is not part of the contract', (d: ReturnType<typeof base>) => { (d.spec as Record<string, unknown>).hooks = 'x' }],
    ['must start with https:// or oci://', (d: ReturnType<typeof base>) => { d.spec.chart.external.repository = 'http://charts.example.test' }],
    ['must be a relative path', (d: ReturnType<typeof base>) => { d.spec.values = ['../secrets.yaml'] }],
    ['does not exist at this commit', (d: ReturnType<typeof base>) => { d.spec.values = ['missing.yaml'] }],
    ['must be fixed for Cluster scope apps', (d: ReturnType<typeof base>) => { d.spec.install.scope = 'Cluster' }],
    ['apiVersion must be', (d: ReturnType<typeof base>) => { d.apiVersion = 'v1' }],
  ])('reports "%s"', (message, change) => {
    const doc = base()
    change(doc)
    expect(problems(doc).some(problem => problem.includes(message))).toBe(true)
  })
})
