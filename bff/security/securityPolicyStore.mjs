import { createHash, randomUUID } from 'node:crypto'
import { IdentityError } from './localIdentity.mjs'
import { settingsPermission } from './securityPolicy.mjs'

const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function effectivePolicy(floor, row) {
  const maximumMinutes = Math.min(row.maximum_minutes, floor.maximumMinutes)
  return {
    ...floor,
    localTotp: floor.localTotp === 'required' ? 'required' : row.local_totp,
    idleMinutes: Math.min(row.idle_minutes, floor.idleMinutes, maximumMinutes),
    maximumMinutes,
    revision: fingerprint([floor.revision, row.revision]),
  }
}

export function securityPolicyDraft(floor, input) {
  const { localTotp, idleMinutes, maximumMinutes } = input
  if (!(localTotp === 'required' || localTotp === 'disabled' && floor.localTotp === 'disabled')
    || !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > floor.idleMinutes
    || !Number.isInteger(maximumMinutes) || maximumMinutes < idleMinutes || maximumMinutes > floor.maximumMinutes) {
    throw new IdentityError(400, 'SECURITY_POLICY_CONSTRAINT')
  }
  return { localTotp, idleMinutes, maximumMinutes }
}

export function createSecurityPolicyStore({ floor, pool, environmentId, tenantId, deploymentEpoch }) {
  const installation = JSON.stringify([environmentId, tenantId])
  async function current(db = pool) {
    if (floor?.management !== 'console') return floor
    const { rows: [row] } = await db.query('SELECT * FROM ok_console.security_settings WHERE installation=$1', [installation])
    // Console management starts at Required (founder D1) until a Super Admin chooses otherwise within the minimum.
    if (row) return effectivePolicy(floor, row)
    return floor.localTotp === 'required' ? floor : { ...floor, localTotp: 'required', revision: fingerprint([floor.revision, 'initial']) }
  }

  // Pins the starting Local TOTP policy once, before the first administrator: a fresh installation starts Disabled
  // when the deployment minimum allows it; an installation that is already initialized keeps Required,
  // the policy it ran with until now. The minutes stay at the deployment limits (effectivePolicy takes the lower
  // value) until a Super Admin sets them. An existing preference row is never changed.
  async function initialize({ initialized }) {
    if (floor?.management !== 'console' || floor.localTotp === 'required') return
    const localTotp = await initialized() ? 'required' : 'disabled'
    await pool.query(`INSERT INTO ok_console.security_settings (installation,revision,local_totp,idle_minutes,maximum_minutes)
      VALUES ($1,$2,$3,1440,1440) ON CONFLICT (installation) DO NOTHING`, [installation, randomUUID(), localTotp])
  }

  async function apply({ expectedRevision, draft, actor, identity, correlationId, recheck, signal }) {
    if (floor.management !== 'console') throw new IdentityError(403)
    const candidate = securityPolicyDraft(floor, draft)
    // Resolve the session and external mapping before borrowing a database
    // client. The transaction then locks the same session row and Local actor.
    await recheck()
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      if (actor.subject.method === 'Local') await identity.actor(db, actor, settingsPermission)
      // Acquire locks in account → installation → session order. The installation
      // lock also serializes first writes, when no preference row exists yet.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['console-security-settings', installation])
      const before = await current(db)
      if (before.revision !== expectedRevision || actor.securityPolicyRevision !== before.revision) {
        throw new IdentityError(409, 'SECURITY_POLICY_CHANGED')
      }
      const valid = await db.query(`SELECT session_digest FROM ok_console.sessions
        WHERE session_digest=$1 AND deployment_epoch=$2 AND authorization_revision=$3
          AND revoked_at IS NULL AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp() FOR UPDATE`,
      [actor.sessionId.slice(7), deploymentEpoch, actor.authorizationRevision])
      if (valid.rowCount !== 1) throw new IdentityError(401)
      const revision = randomUUID()
      const result = await db.query(`INSERT INTO ok_console.security_settings
        (installation,revision,local_totp,idle_minutes,maximum_minutes) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (installation) DO UPDATE SET revision=EXCLUDED.revision, local_totp=EXCLUDED.local_totp,
          idle_minutes=EXCLUDED.idle_minutes, maximum_minutes=EXCLUDED.maximum_minutes RETURNING *`,
      [installation, revision, candidate.localTotp, candidate.idleMinutes, candidate.maximumMinutes])
      const after = effectivePolicy(floor, result.rows[0])
      await db.query(`UPDATE ok_console.sessions SET revoked_at=clock_timestamp(),revoke_reason='SECURITY_POLICY_CHANGED'
        WHERE deployment_epoch=$1 AND authentication_method IN ('Local','OIDC') AND revoked_at IS NULL`, [deploymentEpoch])
      await db.query(`INSERT INTO ok_console.security_settings_audit
        (revision,installation,actor,method,correlation_id,previous,effective) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [revision, installation, fingerprint([actor.subject.providerId, actor.subject.subjectId]), actor.subject.method, correlationId, before, after])
      signal?.throwIfAborted()
      await db.query('COMMIT')
      return after
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }
  return { current, apply, initialize }
}
