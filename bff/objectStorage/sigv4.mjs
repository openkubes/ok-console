// AWS Signature Version 4 for the Object Storage add-on's read-only requests (OK-293).
//
// The Console has no S3 SDK and no other SigV4 code, and the add-on needs only signed GETs with an empty body, so this is
// the minimal header-signing variant (AWS "Create a signed AWS API request", single chunk, no query-string signing).
// It is checked against the published AWS test-suite vectors and a botocore reference (sigv4.test.ts).
import { createHash, createHmac } from 'node:crypto'

export const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const sha256Hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
const hmac = (key, value) => createHmac('sha256', key).update(value, 'utf8').digest()

// RFC 3986 unreserved characters stay; everything else is percent-encoded with upper-case hex (AWS "UriEncode").
const uriEncode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// S3 does not normalize or double-encode the path: each segment is encoded once, "/" is kept.
const canonicalPath = (pathname) => pathname.split('/').map(segment => uriEncode(decodeURIComponent(segment))).join('/') || '/'

const canonicalQuery = (searchParams) => [...searchParams.entries()]
  .map(([key, value]) => [uriEncode(key), uriEncode(value)])
  .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
  .map(([key, value]) => `${key}=${value}`).join('&')

/** `20150830T123600Z` from a Date. */
export const amzDate = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

/**
 * Signs one request. `headers` are the headers to sign (any case; `host` and `x-amz-date` are required); the result is
 * the Authorization header value. Values are trimmed and inner whitespace collapsed, as the specification requires.
 */
export function signatureV4({ method, url, headers, payloadHash = EMPTY_PAYLOAD_SHA256, accessKeyId, secretAccessKey, region, service }) {
  const target = new URL(url)
  const normalized = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value).trim().replace(/\s+/g, ' ')])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const lookup = Object.fromEntries(normalized)
  if (!lookup.host || !/^\d{8}T\d{6}Z$/.test(lookup['x-amz-date'] ?? '')) throw new TypeError('SigV4 needs the host and x-amz-date headers.')
  const signedHeaders = normalized.map(([name]) => name).join(';')
  const canonicalRequest = [method, canonicalPath(target.pathname), canonicalQuery(target.searchParams),
    normalized.map(([name, value]) => `${name}:${value}\n`).join(''), signedHeaders, payloadHash].join('\n')
  const date = lookup['x-amz-date'].slice(0, 8)
  const scope = `${date}/${region}/${service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', lookup['x-amz-date'], scope, sha256Hex(canonicalRequest)].join('\n')
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}
