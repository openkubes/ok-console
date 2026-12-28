import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'

// OK-261: the gateway worker renews its own short-lived target credential with a Kubernetes TokenRequest for
// its dedicated ServiceAccount, over the pinned target TLS. This never extends any user's authorization:
// user credentials are checked separately by Console, and deleting the ServiceAccount invalidates every
// renewed token. The target RBAC grants `create` on serviceaccounts/token for this one ServiceAccount only.
export const RENEWED_LIFETIME_SECONDS = 3600

// One bounded JSON request to a pinned Kubernetes API: the target's CA, and its TLS leaf when one is pinned. Also used
// by the native issuer (ADR-046 two-role access). Response bodies are never logged by callers.
// `maxBytes` bounds the response (default 64 KiB); only bounded, paginated list reads pass a larger value.
// `contentType` defaults to JSON; App Catalog M2 sends server-side apply dry runs as application/apply-patch+yaml (JSON
// is valid YAML).
export function kubernetesRequest(target, { method, path, body, bearer, timeoutMs = 5000, maxBytes = 65_536, contentType = 'application/json' }) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const upstream = request(new URL(target.apiOrigin), {
      method, path, ca: target.apiCa, agent: false, minVersion: 'TLSv1.2', rejectUnauthorized: true,
      signal: AbortSignal.timeout(timeoutMs),
      checkServerIdentity: (host, certificate) => checkServerIdentity(host, certificate) ??
        (target.apiLeafSha256 === undefined || certificate.fingerprint256?.replaceAll(':', '').toLowerCase() === target.apiLeafSha256
          ? undefined : new Error('Kubernetes TLS leaf mismatch.')),
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + bearer,
        ...(payload === undefined ? {} : { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(payload) }) },
    }, async response => {
      try {
        let length = 0
        const chunks = []
        for await (const chunk of response) {
          length += chunk.length
          if (length > maxBytes) throw new Error('Kubernetes response exceeds the limit.')
          chunks.push(chunk)
        }
        const json = response.headers['content-type']?.split(';')[0] === 'application/json' && length
          ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
        resolve({ status: response.statusCode, json })
      } catch (error) { reject(error) }
    })
    upstream.once('error', reject)
    upstream.end(payload)
  })
}

export async function requestTokenRenewal(profile, credential) {
  const [, , namespace, serviceAccount] = profile.credentialSubject.split(':')
  const { status, json } = await kubernetesRequest({ apiOrigin: profile.apiOrigin, apiCa: profile.apiCa, apiLeafSha256: profile.apiLeafSha256 }, {
    method: 'POST', path: `/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccount}/token`, bearer: credential,
    body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest',
      spec: { audiences: [profile.credentialAudience], expirationSeconds: RENEWED_LIFETIME_SECONDS } } })
  if (status !== 201 || json === undefined) throw new Error('The target refused credential renewal.')
  const token = json?.status?.token
  if (typeof token !== 'string') throw new Error('Unexpected TokenRequest response.')
  return token
}
