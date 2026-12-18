import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { readAccessCredential } from './profile.mjs'
import { upstreamPath } from './operations.mjs'

const MAX_RESPONSE = 4 * 1024 * 1024
const AUDIT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export async function readTarget(profile, operation) {
  const path = upstreamPath(operation, profile.namespace)
  if (!path) throw new Error('Unsupported Kubernetes access operation.')
  // Advertise the core/v1 slice only, so kubectl never needs unrelated API group discovery.
  if (path === '/apis') return { status: 200, body: { kind: 'APIGroupList', apiVersion: 'v1', groups: [] } }
  const credential = await readAccessCredential(profile)
  const target = new URL(profile.apiOrigin)
  const { status, body, upstreamAuditId } = await new Promise((resolve, reject) => {
    const upstream = request(target, {
      method: 'GET', path, ca: profile.apiCa, agent: false, minVersion: 'TLSv1.2', rejectUnauthorized: true,
      signal: AbortSignal.timeout(3500),
      checkServerIdentity: (host, certificate) => checkServerIdentity(host, certificate) ??
        (certificate.fingerprint256?.replaceAll(':', '').toLowerCase() === profile.apiLeafSha256
          ? undefined : new Error('Kubernetes TLS leaf mismatch.')),
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + credential, 'Impersonate-User': profile.username },
    }, async response => {
      try {
        const status = response.statusCode
        if (![200, 401, 403, 404, 410, 429].includes(status) || response.headers['content-type']?.split(';')[0] !== 'application/json') {
          response.destroy()
          throw new Error('Unexpected Kubernetes response.')
        }
        let length = 0
        const chunks = []
        for await (const chunk of response) {
          length += chunk.length
          if (length > MAX_RESPONSE) throw new Error('Kubernetes response exceeds the access limit.')
          chunks.push(chunk)
        }
        const auditId = response.headers['audit-id']
        resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          upstreamAuditId: typeof auditId === 'string' && AUDIT_ID.test(auditId) ? auditId : null })
      } catch (error) { reject(error) }
    })
    upstream.once('error', reject)
    upstream.end()
  })
  if (status !== 200) return { status, upstreamAuditId }
  if (path === '/api/v1') {
    if (body.kind !== 'APIResourceList' || body.groupVersion !== 'v1' || !Array.isArray(body.resources)) {
      throw new Error('Unexpected Kubernetes discovery response.')
    }
    return { status, upstreamAuditId, body: { ...body, resources: body.resources.filter(resource => resource.name === 'pods') } }
  }
  return { status, body, upstreamAuditId }
}
