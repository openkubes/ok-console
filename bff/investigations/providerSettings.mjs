import { randomUUID, createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { ConsoleBffError } from '../contract.mjs'
import { validateCsrf } from '../security/session.mjs'
import { sessionEnded } from '../security/authorization.mjs'
import { profile, connectProvider } from './observedProvider.mjs'
import { createReasoningBudget } from './reasoningBudget.mjs'

const reject = (status = 403) => {
  throw new ConsoleBffError(status, status === 503 ? 'SOURCE_UNAVAILABLE' : status === 400 ? 'VALIDATION_FAILED' : 'FORBIDDEN',
    status === 409 ? 'Settings changed. Reload before retrying.' : 'OKAI configuration unavailable.')
}
const matches = (a,b) => a.provider === b.provider && a.model === b.model && a.endpoint === b.endpoint
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const kind = 'okai-provider/v1'

export function providerSettings({ env, pool, codec, identity, authorize, connect = connectProvider,
  readKey = () => readFile('/run/secrets/ok-console/okai-key/api-key', 'utf8') }) {
  const installation = JSON.stringify([env.OK_CONSOLE_ENVIRONMENT_ID, env.OK_CONSOLE_TENANT_ID])
  const mode = env.OK_CONSOLE_OKAI_MANAGEMENT
  const profiles = JSON.parse(env.OK_CONSOLE_OKAI_PROFILES).map(profile)
  if (!['deployment','console'].includes(mode) || !profiles.length || profiles.length > 100 ||
      profiles.some(p => profiles.filter(v => matches(p,v)).length !== 1)) reject(400)
  const select = data => profiles.find(p => matches(p,data)) ?? reject(400)
  const check = createReasoningBudget({ direct: true, reasoning: { reason: (adapter, execution) =>
    adapter.reason({ question: 'How many replicas are ready?', previous: null, facts: { desired: 3, ready: 2 } }, execution) } })
  let generation = 0
  let writingRevision = false
  let lastCheck
  async function load() {
    if (mode === 'deployment') {
      const config = profiles[0]
      const key = config.provider === 'ollama' ? '' : (await readKey()).trim()
      return { config, key, revision: 'deployment', pin: hash([config,key]) }
    }
    const { rows: [row] } = await pool.query('SELECT * FROM ok_console.okai_provider WHERE installation=$1', [installation])
    if (!row) return { revision: 'empty' }
    const value = codec.decrypt({ keyId: row.key_id, ciphertext: row.ciphertext })
    if (value.kind !== kind || value.installation !== installation || value.revision !== row.revision) reject()
    if (!value.config) return { revision: row.revision }
    const config = profiles.find(p => matches(p,value.config))
    if (!config || hash(config) !== hash(value.config)) return { revision: row.revision, blocked: true }
    return { config, key: value.key, revision: row.revision, pin: row.revision }
  }
  async function active() {
    const { revision, pin, config, key } = await load()
    if (!config) reject(503)
    const adapter = await connect(config,key)
    return { ...adapter, endpoint: config.endpoint, observed: config.provider === 'ollama',
      revision, pin, current: async () => {
        const before = generation
        return !writingRevision && (await load()).pin === pin && !writingRevision && before === generation
      },
      report: ok => { lastCheck = { pin, ok, at: new Date().toISOString() } } }
  }
  async function save(previous, config, key, actor, signal) {
    const revision = randomUUID()
    const envelope = codec.encrypt({ kind, installation, revision, config, key })
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      if (actor.subject.method === 'Local') await identity.actor(db, actor, 'okai.settings.manage')
      const locked = await db.query(`SELECT session_digest FROM ok_console.sessions
        WHERE session_digest=$1 AND deployment_epoch=$2 AND authorization_revision=$3 AND revoked_at IS NULL
          AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp() FOR SHARE`,
      [actor.sessionId.slice(7),actor.deploymentEpoch,actor.authorizationRevision])
      if (locked.rowCount !== 1) reject()
      const args = [installation,revision,envelope.keyId,envelope.ciphertext]
      const write = previous.revision === 'empty'
        ? await db.query('INSERT INTO ok_console.okai_provider (installation,revision,key_id,ciphertext) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', args)
        : await db.query('UPDATE ok_console.okai_provider SET revision=$2,key_id=$3,ciphertext=$4,changed_at=clock_timestamp() WHERE installation=$1 AND revision=$5', [...args,previous.revision])
      if (write.rowCount !== 1) reject(409)
      const source = config ?? previous.config
      await db.query('INSERT INTO ok_console.okai_provider_audit (revision,installation,actor,action,provider,model) VALUES ($1,$2,$3,$4,$5,$6)',
        [revision,installation,hash([actor.subject.providerId,actor.subject.subjectId]),config ? 'save' : 'remove',source?.provider ?? 'disabled',source?.model ?? 'disabled'])
      signal.throwIfAborted()
      // One Console replica. Fence observations across the commit acknowledgement.
      writingRevision = true
      try { await db.query('COMMIT') } finally { generation++; writingRevision = false }
      return revision
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }
  async function settings({ request, response, readJson, expectedOrigin }) {
    const writing = request.method === 'POST'
    const verify = async () => {
      const { decision, context } = await authorize(request)
      if (!decision.allowed) reject(sessionEnded(decision.reason) ? 401 : 403)
      const s = context.subject
      if (s.method === 'Local' ? !(s.providerId === 'installation-local' && s.assurance.includes('TOTP') &&
          s.assurance.includes('Password') && context.permissions.includes('local.policy.admin')) :
        !(s.method === 'OIDC' && s.providerId === env.OK_CONSOLE_OIDC_PROVIDER_ID && env.OK_CONSOLE_OIDC_ENABLED === 'true')) reject()
      if (writing && !validateCsrf({ method: 'POST', origin: request.headers.origin, expectedOrigin,
        token: request.headers['x-csrf-token'], context })) reject()
      return context
    }
    const abort = new AbortController()
    const closed = () => abort.abort()
    response.once('close', closed)
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(55000)])
    try {
      const actor = await verify()
      const verifyAgain = async () => {
        if ((await verify()).sessionId !== actor.sessionId) reject()
        signal.throwIfAborted()
      }
      const state = await load()
      let tested = false
      if (writing) {
        if (request.headers['content-type']?.split(';')[0] !== 'application/json') reject(400)
        const data = await readJson(request,4096)
        if (!data || !['save','remove','test'].includes(data.action) ||
            Object.keys(data).some(k => !['action','revision','provider','endpoint','model','key'].includes(k))) reject(400)
        if (data.revision !== state.revision) reject(409)
        if (mode !== 'console' && data.action !== 'test') reject()
        if (data.action === 'remove') {
          if (!state.config && !state.blocked) reject(400)
          await verifyAgain()
          await save(state,null,null,actor,signal)
        } else {
          const config = select(data)
          const reuse = config.provider === state.config?.provider && config.endpoint === state.config.endpoint
          if (mode === 'deployment' && (!matches(config,state.config) || data.key !== undefined)) reject()
          if (data.key !== undefined && (config.provider === 'ollama' || typeof data.key !== 'string' || !data.key)) reject(400)
          const key = data.key ?? (reuse ? state.key : '')
          const isActive = state.config && matches(config,state.config) && !data.key
          try {
            const adapter = await connect(config,key)
            await verifyAgain()
            await adapter.ready(signal)
            await verifyAgain()
            if (await check(adapter,{ signal, deadline: performance.now()+55000 },actor.subject.id) !== 'ready') reject(503)
            tested = true
          } finally {
            if (isActive) lastCheck = { pin: state.pin, ok: tested, at: new Date().toISOString() }
          }
          await verifyAgain()
          if (data.action === 'save') {
            const pin = await save(state,config,key,actor,signal)
            lastCheck = { pin, ok: true, at: new Date().toISOString() }
          }
        }
      } else if (request.method !== 'GET') reject(405)
      const current = writing ? await load() : state
      await verifyAgain()
      return { mode, profiles: mode === 'console' ? profiles : [current.config], revision: current.revision,
        active: current.config ?? null, keyConfigured: Boolean(current.key), blocked: !!current.blocked, tested,
        status: lastCheck && lastCheck.pin === current.pin ? { ok: lastCheck.ok, at: lastCheck.at } : null }
    } catch (error) {
      if (error instanceof ConsoleBffError) throw error
      reject(503)
    } finally { response.off('close', closed) }
  }
  return { active, settings }
}
