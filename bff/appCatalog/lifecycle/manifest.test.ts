import { describe, expect, it } from 'vitest'
import { canonicalJson, filesDigest, ManifestError, normalizedDigest, objectSetDigest, parseManifest } from './manifest.mjs'

const deployment = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: podinfo
  labels: { app: podinfo }
spec:
  replicas: 1
`
const configMap = `apiVersion: v1
kind: ConfigMap
metadata:
  name: podinfo-config
data:
  greeting: "{{ not a template }}"
  port: "9898"
`

describe('canonical JSON (RFC 8785)', () => {
  it('sorts keys and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: { z: 1.5, y: -0 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":0,"z":1.5}}')
  })
  it('orders keys by UTF-16 code units', () => {
    expect(canonicalJson({ 'é': 1, z: 2, Z: 3 })).toBe('{"Z":3,"z":2,"é":1}')
  })
  it('refuses values JSON cannot represent', () => {
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(ManifestError)
  })
})

describe('normalized object set', () => {
  it('ignores document order, comments, formatting and Helm source comments', () => {
    const original = `${deployment}---\n${configMap}`
    const helmStored = `---\n# Source: podinfo/templates/manifest.yaml\n${configMap}---\n# Source: podinfo/templates/manifest.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata: { labels: { app: podinfo }, name: podinfo }\nspec: { replicas: 1 }\n`
    expect(normalizedDigest(helmStored, 'team-a')).toBe(normalizedDigest(original, 'team-a'))
  })
  it('changes when content changes', () => {
    expect(normalizedDigest(deployment.replace('replicas: 1', 'replicas: 2'), 'team-a')).not.toBe(normalizedDigest(deployment, 'team-a'))
  })
  it('keeps literal template text as data', () => {
    const [item] = parseManifest(configMap, 'team-a')
    expect(item.object.data.greeting).toBe('{{ not a template }}')
  })
  it('fills the target namespace into the identity only', () => {
    const [item] = parseManifest(deployment, 'team-a')
    expect(item.identity).toEqual({ group: 'apps', kind: 'Deployment', namespace: 'team-a', name: 'podinfo' })
    expect(item.object.metadata.namespace).toBeUndefined()
  })
  it('refuses duplicate identities, also when one names the target namespace explicitly', () => {
    expect(() => parseManifest(`${deployment}---\n${deployment}`, 'team-a')).toThrow(expect.objectContaining({ code: 'MANIFEST_DUPLICATE' }))
    const explicit = deployment.replace('  name: podinfo', '  name: podinfo\n  namespace: team-a')
    expect(() => parseManifest(`${deployment}---\n${explicit}`, 'team-a')).toThrow(expect.objectContaining({ code: 'MANIFEST_DUPLICATE' }))
  })
  it('drops empty documents and refuses documents without an identity', () => {
    expect(parseManifest(`---\n---\n${deployment}---\n`, 'team-a')).toHaveLength(1)
    expect(() => parseManifest('just: data\n', 'team-a')).toThrow(expect.objectContaining({ code: 'MANIFEST_INVALID' }))
    expect(() => parseManifest('- a\n- b\n', 'team-a')).toThrow(expect.objectContaining({ code: 'MANIFEST_INVALID' }))
  })
  it('refuses custom tags and invalid YAML', () => {
    expect(() => parseManifest(`${deployment}  x: !!js/function "f"\n`, 'team-a')).toThrow(ManifestError)
    expect(() => parseManifest('a: [\n', 'team-a')).toThrow(ManifestError)
  })
  it('does not turn YAML timestamps into dates (core schema)', () => {
    const [item] = parseManifest(`${configMap}  when: 2026-12-27\n`, 'team-a')
    expect(item.object.data.when).toBe('2026-12-27')
  })
  it('limits the size', () => {
    expect(() => parseManifest(`${configMap}  big: "${'x'.repeat(256 * 1024)}"\n`, 'team-a')).toThrow(expect.objectContaining({ code: 'MANIFEST_TOO_LARGE' }))
  })
  it('hashes the empty set deterministically', () => {
    expect(objectSetDigest([])).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('file digest', () => {
  it('binds paths and bytes, independent of insertion order', () => {
    const a = filesDigest({ 'Chart.yaml': 'name: x\n', 'manifest.yaml': 'a: 1\n' })
    expect(filesDigest({ 'manifest.yaml': 'a: 1\n', 'Chart.yaml': 'name: x\n' })).toBe(a)
    expect(filesDigest({ 'Chart.yaml': 'name: x\n', 'manifest.yaml': 'a: 2\n' })).not.toBe(a)
    expect(filesDigest({ 'Chart.yaml': 'name: x\n', 'other.yaml': 'a: 1\n' })).not.toBe(a)
  })
})
