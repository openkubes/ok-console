import { createHash, X509Certificate } from 'node:crypto'
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { requestTokenRenewal } from './renewal.mjs'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const pin = /^[a-f0-9]{64}$/
const requireValid = condition => {
  if (!condition) throw new Error('Invalid Kubernetes access capability.')
}
const absoluteFile = value => typeof value === 'string' && value.startsWith('/') && !/[\x00-\x1f\x7f]/.test(value)
const httpsOrigin = value => {
  const url = typeof value === 'string' && URL.parse(value)
  requireValid(url?.protocol === 'https:' && url.origin === value)
  return url
}
const boundedRead = async (file, max) => {
  requireValid(absoluteFile(file))
  const descriptor = await open(file, 'r')
  try {
    const stat = await descriptor.stat()
    requireValid(stat.isFile() && stat.size > 0 && stat.size <= max)
    const bytes = Buffer.alloc(max + 1)
    const { bytesRead } = await descriptor.read(bytes, 0, bytes.length, 0)
    requireValid(bytesRead === stat.size)
    return bytes.subarray(0, bytesRead)
  } finally { await descriptor.close() }
}

// The decision input has no UI/session semantics. A consumer maps a verified identity to this stable tuple.
export const kubernetesUser = ({ installationId, environmentId, tenantId, clusterUid }, { issuer, subject }) =>
  'ok-access:' + createHash('sha256').update(JSON.stringify([installationId, environmentId, tenantId, clusterUid, issuer, subject])).digest('hex')

export async function loadAccessProfile(file) {
  const profile = JSON.parse((await boundedRead(file, 16_384)).toString('utf8'))
  const names = ['installationId', 'environmentId', 'tenantId', 'clusterName', 'routeId', 'namespace']
  const allKeys = [...names, 'clusterUid', 'enrollmentId', 'ownerApproval', 'operator', 'apiOrigin', 'apiCaFile',
    'apiLeafSha256', 'credentialFile', 'credentialSubject', 'credentialAudience']
  requireValid(profile && typeof profile === 'object' && Object.keys(profile).length === allKeys.length &&
    allKeys.every(key => Object.hasOwn(profile, key)))
  requireValid(names.every(key => typeof profile[key] === 'string' && name.test(profile[key])))
  requireValid([profile.clusterUid, profile.enrollmentId].every(value => typeof value === 'string' && uuid.test(value)))
  requireValid(typeof profile.ownerApproval === 'string' && /^[a-zA-Z0-9._/-]{1,120}$/.test(profile.ownerApproval))
  const operator = profile.operator
  requireValid(operator && Object.keys(operator).length === 2 && typeof operator.issuer === 'string' &&
    operator.issuer.length <= 256 && (operator.issuer === 'installation-local' || httpsOrigin(operator.issuer)) &&
    typeof operator.subject === 'string' && /^[^\s\x00-\x1f\x7f]{1,256}$/.test(operator.subject))
  requireValid(typeof profile.apiLeafSha256 === 'string' && pin.test(profile.apiLeafSha256) && absoluteFile(profile.credentialFile))
  requireValid(typeof profile.credentialSubject === 'string' && /^system:serviceaccount:[a-z0-9-]{1,63}:[a-z0-9-]{1,63}$/.test(profile.credentialSubject) &&
    typeof profile.credentialAudience === 'string' && /^[^\s\x00-\x1f\x7f]{1,256}$/.test(profile.credentialAudience))
  httpsOrigin(profile.apiOrigin)
  const apiCa = await boundedRead(profile.apiCaFile, 65_536)
  for (const block of apiCa.toString().trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)) {
    requireValid(/^-----BEGIN CERTIFICATE-----\r?\n(?:[a-zA-Z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/.test(block) &&
      new X509Certificate(block).ca)
  }
  const revision = createHash('sha256').update(JSON.stringify(allKeys.map(key => profile[key]))).update(apiCa).digest('hex')
  return Object.freeze({ ...profile, operator: Object.freeze(operator), apiCa, revision,
    clusterId: 'cluster-' + profile.clusterName, username: kubernetesUser(profile, operator) })
}

const credentialClaims = (profile, token, seconds) => {
  requireValid(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  // Parsing is a custody check. Only the pinned Kubernetes API authenticates this token.
  requireValid(claims.sub === profile.credentialSubject && Array.isArray(claims.aud) &&
    claims.aud.length === 1 && claims.aud[0] === profile.credentialAudience &&
    Number.isInteger(claims.iat) && Number.isInteger(claims.exp) && Number.isInteger(claims.nbf) &&
    claims.nbf <= seconds && claims.iat <= seconds && claims.exp > seconds && claims.exp - claims.iat <= 3600)
  return claims
}

// OK-261: a renewed worker credential lives in this process (and is written back to the credential file when it is
// writable). It is bound to the profile's subject and audience by the same custody checks as the file.
const renewal = { token: undefined, pending: undefined }
export const resetCredentialRenewal = () => { renewal.token = undefined; renewal.pending = undefined }

const writeBack = async (file, token) => {
  const temporary = `${file}.renewed-${process.pid}`
  try {
    await writeFile(temporary, token + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } catch { await rm(temporary, { force: true }).catch(() => {}) /* Read-only mounts keep the renewal in memory. */ }
}

export const readAccessCredential = async (profile, now = Date.now(), renew = requestTokenRenewal) => {
  const seconds = Math.floor(now / 1000)
  const candidates = []
  try {
    const token = (await boundedRead(profile.credentialFile, 8192)).toString().trim()
    candidates.push({ token, claims: credentialClaims(profile, token, seconds) })
  } catch { /* A missing or expired file is acceptable while a renewed credential is valid. */ }
  if (renewal.token) {
    try { candidates.push({ token: renewal.token, claims: credentialClaims(profile, renewal.token, seconds) }) }
    catch { renewal.token = undefined }
  }
  requireValid(candidates.length > 0)
  const best = candidates.reduce((a, b) => b.claims.exp > a.claims.exp ? b : a)
  // Renew once a third of the lifetime remains; one renewal at a time, and failures retry on a later read.
  if (!renewal.pending && best.claims.exp - seconds < (best.claims.exp - best.claims.iat) / 3) {
    renewal.pending = (async () => {
      const token = await renew(profile, best.token)
      credentialClaims(profile, token, Math.floor(Date.now() / 1000))
      renewal.token = token
      await writeBack(profile.credentialFile, token)
    })().catch(() => {}).finally(() => { renewal.pending = undefined })
  }
  return best.token
}
