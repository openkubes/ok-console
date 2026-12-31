// Read-only RustFS client for the Object Storage add-on (OK-293). GET only, over TLS verified against the configured CA,
// signed with the server-side reader credentials. No object data is ever requested: only health and admin metadata.
import https from 'node:https'
import { amzDate, EMPTY_PAYLOAD_SHA256, signatureV4 } from './sigv4.mjs'

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 5_000

export class ObjectStorageRequestError extends Error {
  /** reason: UNREACHABLE | TLS | TIMEOUT | DENIED | UNAUTHENTICATED | HTTP | INVALID_RESPONSE */
  constructor(reason, message, status = null) {
    super(message)
    this.name = 'ObjectStorageRequestError'
    this.reason = reason
    this.status = status
  }
}

const TLS_CODES = /^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS_|ERR_SSL_|ERR_INVALID_CERT|HOSTNAME_MISMATCH)/

/**
 * `endpoint`: https URL of the S3 API. `ca`: PEM bundle that must verify the server. `serverName`: optional TLS name to
 * verify instead of the URL host (port-forwarded development only; verification is never disabled).
 * `credentials()`: returns { accessKeyId, secretAccessKey } on every call, so a rotated Secret is picked up.
 */
export function createRustfsClient({ endpoint, ca, serverName = null, credentials, region = 'us-east-1', timeoutMs = DEFAULT_TIMEOUT_MS,
  request = https.request, now = () => new Date() }) {
  const base = new URL(endpoint)
  if (base.protocol !== 'https:') throw new TypeError('The object storage endpoint must use https.')
  if (!ca) throw new TypeError('The object storage endpoint needs a CA bundle.')
  function get(path, { signed = true, signal } = {}) {
    const url = new URL(path, base)
    const headers = { host: url.host }
    if (signed) {
      const keys = credentials()
      headers['x-amz-date'] = amzDate(now())
      headers['x-amz-content-sha256'] = EMPTY_PAYLOAD_SHA256
      headers.authorization = signatureV4({ method: 'GET', url: url.href, headers: { host: headers.host, 'x-amz-date': headers['x-amz-date'],
        'x-amz-content-sha256': headers['x-amz-content-sha256'] }, accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey,
      region, service: 's3' })
    }
    return new Promise((resolve, reject) => {
      // Node verifies the certificate chain against `ca` and the name against `servername` (or the URL host).
      const req = request(url, { method: 'GET', agent: false, ca, rejectUnauthorized: true, headers: { ...headers, accept: 'application/json' },
        ...(serverName ? { servername: serverName } : {}), signal, timeout: timeoutMs }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_RESPONSE_BYTES) { req.destroy(new ObjectStorageRequestError('INVALID_RESPONSE', 'The object storage response is too large.')); return }
          chunks.push(chunk)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      })
      req.on('timeout', () => req.destroy(new ObjectStorageRequestError('TIMEOUT', 'The object storage did not answer in time.')))
      req.on('error', (error) => {
        if (error instanceof ObjectStorageRequestError) return reject(error)
        if (TLS_CODES.test(error?.code ?? '')) return reject(new ObjectStorageRequestError('TLS', 'The object storage certificate could not be verified.'))
        if (error?.name === 'AbortError') return reject(new ObjectStorageRequestError('TIMEOUT', 'The request was cancelled.'))
        reject(new ObjectStorageRequestError('UNREACHABLE', 'The object storage endpoint is unreachable.'))
      })
      req.end()
    })
  }

  /** Signed admin GET that must answer 200 with JSON. */
  async function getJson(path, options) {
    const { status, body } = await get(path, options)
    if (status === 403) throw new ObjectStorageRequestError('DENIED', 'The reader identity is not allowed this request.', status)
    if (status === 401) throw new ObjectStorageRequestError('UNAUTHENTICATED', 'The reader credentials were refused.', status)
    if (status !== 200) throw new ObjectStorageRequestError('HTTP', `The object storage answered ${status}.`, status)
    try { return JSON.parse(body) } catch { throw new ObjectStorageRequestError('INVALID_RESPONSE', 'The object storage answered with invalid JSON.', status) }
  }

  return { get, getJson }
}
