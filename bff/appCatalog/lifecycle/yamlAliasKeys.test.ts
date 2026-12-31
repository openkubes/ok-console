import { describe, expect, it } from 'vitest'
import { ManifestError, MAX_MANIFEST_BYTES, parseManifest } from './manifest.mjs'

// Console 1.4.1 (GHSA-2xrw-5p2q-h55j, CVE-2026-162278): js-yaml before 4.3.3 stringifies sequence keys built from
// aliases without a bound, so a small document can expand into gigabytes of key strings and exhaust the Console
// process. js-yaml 4.3.3 caps such keys at 20 items and 256 characters, and rejects nested-array keys. These tests go
// through the product's own parser and fail if a vulnerable js-yaml comes back. The documents stay small here: on a
// vulnerable version they parse into megabyte keys rather than exhausting the test worker.
const anchored = 'A'.repeat(10_000)
const aliasKey = (suffix: string) => `[${Array(100).fill('*s').join(', ')}, ${suffix}]`
const object = (keys: string[]) => `apiVersion: v1
kind: ConfigMap
metadata:
  name: alias-keys
anchor: &s ${anchored}
data:
${keys.map(key => `  ? ${key}\n  : value`).join('\n')}
`

describe('App Catalog YAML: alias-expanded sequence keys stay bounded (GHSA-2xrw-5p2q-h55j)', () => {
  it('refuses keys that would expand without bound instead of building them', () => {
    // Each key would be one megabyte of text before 4.3.3. With the bound, they share their first 256 characters and
    // collide, which the parser reports as invalid YAML.
    const text = object([aliasKey('first'), aliasKey('second'), aliasKey('third')])
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_MANIFEST_BYTES)
    const started = performance.now()
    expect(() => parseManifest(text, 'team-a')).toThrow(ManifestError)
    expect(() => parseManifest(text, 'team-a')).toThrow('The rendered manifest is not valid YAML.')
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('keeps an ordinary sequence key short and parses the object', () => {
    const [parsed] = parseManifest(object(['[a, b]']), 'team-a')
    expect(Object.keys(parsed.object.data)).toEqual(['a,b'])
  })

  it('rejects a nested sequence key', () => {
    expect(() => parseManifest(object(['[[a, b], c]']), 'team-a')).toThrow('The rendered manifest is not valid YAML.')
  })
})
