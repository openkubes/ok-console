// App Catalog M2 §8.2: one deterministic normalization of a rendered manifest, used for the original rendering, the
// rendering of the generated confirmed chart and `helm get manifest` alike. Helm sorts documents by kind and adds
// `# Source:` comments, so raw bytes are never compared: documents are parsed (YAML core schema, no custom tags), every
// object gets its identity (API group, kind, namespace, name), duplicates are refused, each object is serialized as
// canonical JSON (RFC 8785) and the sorted list is hashed.
import { createHash } from 'node:crypto'
import yaml from 'js-yaml'

// Rendered output is limited so the Helm release record (chart snapshot plus manifest) stays well below 1 MiB.
export const MAX_MANIFEST_BYTES = 256 * 1024
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/
const KIND = /^[A-Za-z][A-Za-z0-9]{0,62}$/
const API_VERSION = /^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?\/)?v[0-9][a-z0-9]{0,30}$/

export class ManifestError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ManifestError'
    this.code = code
  }
}

export const sha256 = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// RFC 8785 (JCS): object keys sorted by UTF-16 code units, ECMAScript number and string serialization, no whitespace.
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ManifestError('MANIFEST_INVALID', 'The manifest contains a number JSON cannot represent.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  throw new ManifestError('MANIFEST_INVALID', 'The manifest contains a value JSON cannot represent.')
}

export const groupOf = (apiVersion) => apiVersion.includes('/') ? apiVersion.split('/')[0] : ''

// The identity of one object: API group, kind, namespace (the target when omitted) and name.
export function identityOf(object, targetNamespace) {
  return { group: groupOf(object.apiVersion), kind: object.kind, namespace: object.metadata?.namespace ?? targetNamespace,
    name: object.metadata.name }
}
export const identityKey = ({ group, kind, namespace, name }) => `${group}/${kind}/${namespace ?? ''}/${name}`

// Parses a rendered manifest into objects. Every document must be an object with apiVersion, kind and metadata.name;
// empty documents are dropped. `targetNamespace` fills the identity of objects without a namespace.
export function parseManifest(text, targetNamespace) {
  if (typeof text !== 'string') throw new ManifestError('MANIFEST_INVALID', 'The rendered manifest is not text.')
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new ManifestError('MANIFEST_TOO_LARGE', 'The rendered manifest is larger than 256 KiB.')
  let documents
  try {
    documents = yaml.loadAll(text, null, { schema: yaml.CORE_SCHEMA, json: false })
  } catch {
    throw new ManifestError('MANIFEST_INVALID', 'The rendered manifest is not valid YAML.')
  }
  const objects = []
  const seen = new Set()
  for (const document of documents) {
    if (document === null || document === undefined) continue
    if (!isObject(document) || typeof document.apiVersion !== 'string' || typeof document.kind !== 'string' ||
      !isObject(document.metadata) || typeof document.metadata.name !== 'string') {
      throw new ManifestError('MANIFEST_INVALID', 'Every rendered document must be an object with apiVersion, kind and metadata.name.')
    }
    if (!API_VERSION.test(document.apiVersion) || !KIND.test(document.kind) || !NAME.test(document.metadata.name) ||
      (document.metadata.namespace !== undefined && (typeof document.metadata.namespace !== 'string' || !NAME.test(document.metadata.namespace)))) {
      throw new ManifestError('MANIFEST_INVALID', `The rendered object ${document.kind}/${document.metadata.name} has an invalid identity.`)
    }
    const identity = identityOf(document, targetNamespace)
    const key = identityKey(identity)
    if (seen.has(key)) throw new ManifestError('MANIFEST_DUPLICATE', `The rendering contains ${document.kind}/${document.metadata.name} twice.`)
    seen.add(key)
    objects.push({ identity, key, object: document, canonical: canonicalJson(document) })
  }
  return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// SHA-256 over the canonical objects in identity order.
export const objectSetDigest = (objects) => sha256(objects.map(item => item.canonical).join('\n'))

export const normalizedDigest = (text, targetNamespace) => objectSetDigest(parseManifest(text, targetNamespace))

// Exact bytes of a set of files ({ path: Buffer|string }): sorted paths with their sha256.
export function filesDigest(files) {
  const lines = Object.keys(files).sort().map(path => `${path}\0${createHash('sha256').update(files[path]).digest('hex')}\n`)
  return sha256(lines.join(''))
}
