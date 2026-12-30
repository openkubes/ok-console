import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { issuerKey } from './issuer.mjs'

// ADR-046 amendment (final access model), OK-269 Q3: the issuer's (and writer's) latest renewed one-hour token survives
// a Console restart or upgrade, sealed in PostgreSQL. Without it, a restart after the mounted seed expired leaves the
// issuer unready until a cluster owner reseeds.
// - Key separation: the sealing key is derived (HKDF-SHA256) from the installation's envelope key with its own info
//   string; the envelope key itself never seals a token, and a session or TOTP ciphertext never opens one.
// - Binding: the AAD is the row (environment, tenant, cluster, ServiceAccount UID, issuer identity), so a sealed token
//   cannot be moved to another cluster, identity or profile generation.
// - Atomic replacement: one statement per save, and a stored token is only ever replaced by one that expires later
//   (or by a new issuer identity). Loads are re-checked by the issuer (subject, UID, audience, <= 1 h, not expired).
// - Fail closed: any read, key or decryption failure means "nothing stored"; the issuer falls back to its seed.
// - Never logged, never returned by an API, never written to evidence.
const INFO = Buffer.from('openkubes-console/native-issuer-custody/v1')
const VERSION = 'c1'

export const custodyKeyOf = (envelopeKey) => Buffer.from(hkdfSync('sha256', envelopeKey, Buffer.alloc(0), INFO, 32))
const identityOf = profile => createHash('sha256').update(issuerKey(profile)).digest('hex')

export function createIssuerCustody({ pool, keys, primaryKeyId, environmentId, tenantId, random = randomBytes }) {
  const derived = new Map([...Object.entries(keys)].map(([keyId, value]) => [keyId,
    custodyKeyOf(Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64'))]))
  if (!derived.has(primaryKeyId)) throw new Error('Issuer custody needs the primary envelope key.')
  const rowOf = profile => ({ clusterId: profile.nativeIssuer.clusterId, saUid: profile.nativeIssuer.serviceAccount.uid, identity: identityOf(profile) })
  const aad = row => Buffer.from(JSON.stringify(['native-issuer-custody/v1', environmentId, tenantId, row.clusterId, row.saUid, row.identity]))

  const seal = (row, token) => {
    const nonce = random(12)
    const cipher = createCipheriv('aes-256-gcm', derived.get(primaryKeyId), nonce)
    cipher.setAAD(aad(row))
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
    return [VERSION, nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.')
  }
  const open = (row, keyId, sealed) => {
    const [version, nonce, tag, encrypted, extra] = String(sealed).split('.')
    const key = derived.get(keyId)
    if (!key || version !== VERSION || extra !== undefined) throw new Error('unsealable')
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'))
    decipher.setAAD(aad(row))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8')
  }

  return {
    async load(profile) {
      try {
        const row = rowOf(profile)
        const { rows: [stored] } = await pool.query(`SELECT key_id, sealed FROM ok_console.native_issuer_custody
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND service_account_uid = $4::uuid
            AND issuer_identity = $5 AND expires_at > clock_timestamp()`,
        [environmentId, tenantId, row.clusterId, row.saUid, row.identity])
        return stored ? open(row, stored.key_id, stored.sealed) : undefined
      } catch { return undefined }
    },
    // UAM-3a lab qualification: whether this identity's stored token exists but expired (an outage longer than the
    // renewal window), so readiness says "credentials expired" instead of "missing". Never returns the token.
    async expired(profile) {
      try {
        const row = rowOf(profile)
        const { rows: [stored] } = await pool.query(`SELECT 1 FROM ok_console.native_issuer_custody
          WHERE environment_id = $1 AND tenant_id = $2 AND cluster_id = $3 AND service_account_uid = $4::uuid
            AND issuer_identity = $5 AND expires_at <= clock_timestamp()`,
        [environmentId, tenantId, row.clusterId, row.saUid, row.identity])
        return Boolean(stored)
      } catch { return false }
    },
    async save(profile, token, claims) {
      try {
        const row = rowOf(profile)
        await pool.query(`INSERT INTO ok_console.native_issuer_custody AS c (environment_id, tenant_id, cluster_id, service_account_uid,
            issuer_identity, key_id, sealed, expires_at)
          VALUES ($1, $2, $3, $4::uuid, $5, $6, $7, to_timestamp($8))
          ON CONFLICT (environment_id, tenant_id, cluster_id, service_account_uid) DO UPDATE
            SET issuer_identity = EXCLUDED.issuer_identity, key_id = EXCLUDED.key_id, sealed = EXCLUDED.sealed,
              expires_at = EXCLUDED.expires_at, updated_at = clock_timestamp()
            WHERE c.issuer_identity <> EXCLUDED.issuer_identity OR c.expires_at < EXCLUDED.expires_at`,
        [environmentId, tenantId, row.clusterId, row.saUid, row.identity, primaryKeyId, seal(row, token), claims.exp])
        return true
      } catch { return false }
    },
    // A disabled or replaced issuer: its stored token is discarded (only that identity's row).
    async forget(profile) {
      try {
        const row = rowOf(profile)
        await pool.query(`DELETE FROM ok_console.native_issuer_custody WHERE environment_id = $1 AND tenant_id = $2
          AND cluster_id = $3 AND service_account_uid = $4::uuid AND issuer_identity = $5`,
        [environmentId, tenantId, row.clusterId, row.saUid, row.identity])
      } catch { /* expires on its own within the hour */ }
    },
  }
}
