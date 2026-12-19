import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'

// OK-261: the gateway worker renews its own short-lived target credential with a Kubernetes TokenRequest for
// its dedicated ServiceAccount, over the pinned target TLS. This never extends any user's authorization:
// user credentials are checked separately by Console, and deleting the ServiceAccount invalidates every
// renewed token. The target RBAC grants `create` on serviceaccounts/token for this one ServiceAccount only.
export const RENEWED_LIFETIME_SECONDS = 3600

export function requestTokenRenewal(profile, credential) {
  const [, , namespace, serviceAccount] = profile.credentialSubject.split(':')
  const body = JSON.stringify({ apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest',
    spec: { audiences: [profile.credentialAudience], expirationSeconds: RENEWED_LIFETIME_SECONDS } })
  return new Promise((resolve, reject) => {
    const upstream = request(new URL(profile.apiOrigin), {
      method: 'POST', path: `/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccount}/token`,
      ca: profile.apiCa, agent: false, minVersion: 'TLSv1.2', rejectUnauthorized: true, signal: AbortSignal.timeout(5000),
      checkServerIdentity: (host, certificate) => checkServerIdentity(host, certificate) ??
        (certificate.fingerprint256?.replaceAll(':', '').toLowerCase() === profile.apiLeafSha256
          ? undefined : new Error('Kubernetes TLS leaf mismatch.')),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        Authorization: 'Bearer ' + credential },
    }, async response => {
      try {
        let length = 0
        const chunks = []
        for await (const chunk of response) {
          length += chunk.length
          if (length > 65_536) throw new Error('TokenRequest response exceeds the limit.')
          chunks.push(chunk)
        }
        if (response.statusCode !== 201 || response.headers['content-type']?.split(';')[0] !== 'application/json') {
          throw new Error('The target refused credential renewal.')
        }
        const token = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.status?.token
        if (typeof token !== 'string') throw new Error('Unexpected TokenRequest response.')
        resolve(token)
      } catch (error) { reject(error) }
    })
    upstream.once('error', reject)
    upstream.end(body)
  })
}
