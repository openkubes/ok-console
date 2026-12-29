// App Catalog M2 §10–§12: deployment records (mutable current state) and operation events (INSERT-only). A claim and its
// `operation_started` event commit in one transaction; so do a release of the claim and its outcome event. Interrupted
// operations become NeedsAttention from database facts only. The memory store has the same contract (unit tests).
import { randomUUID } from 'node:crypto'

export const TRANSITIONAL = Object.freeze({ install: 'Installing', upgrade: 'Upgrading', uninstall: 'Uninstalling' })
const TRANSITIONAL_STATES = Object.values(TRANSITIONAL)

export class LifecycleStoreError extends Error {
  constructor(code) {
    super(code)
    this.name = 'LifecycleStoreError'
    this.code = code
  }
}

const iso = (value) => (value ? new Date(value).toISOString() : null)
const recordOf = (row) => row && Object.freeze({ id: row.id, tenantId: row.tenant_id, clusterId: row.cluster_id, clusterUid: row.cluster_uid,
  namespace: row.namespace, release: row.release_name, sourceId: row.source_id, app: row.app_name, environment: row.environment ?? null,
  commit: row.commit_sha ?? null, tree: row.tree_sha ?? null, chartDigest: row.chart_digest ?? null, valuesDigests: row.values_digests ?? [],
  confirmedChartDigest: row.confirmed_chart_digest ?? null, objectSetDigest: row.object_set_digest ?? null, revision: row.revision ?? null,
  objects: row.objects ?? [], state: row.state, claimingOperation: row.claiming_operation ?? null, createdBy: row.created_by,
  createdAt: iso(row.created_at), changedAt: iso(row.changed_at) })
const eventOf = (row) => Object.freeze({ id: row.id, seq: Number(row.seq), operationId: row.operation_id, deploymentId: row.deployment_id ?? null,
  clusterId: row.cluster_id, clusterUid: row.cluster_uid, namespace: row.namespace, release: row.release_name, type: row.event_type, action: row.action,
  actorId: row.actor_id, actorDisplay: row.actor_display, serviceAccount: row.service_account ?? null, serviceAccountUid: row.service_account_uid ?? null,
  inputs: row.inputs ?? null, expected: row.expected ?? null, anchorName: row.anchor_name ?? null, anchorUid: row.anchor_uid ?? null,
  tokenJti: row.token_jti ?? null, requestedSeconds: row.requested_seconds ?? null, actualSeconds: row.actual_seconds ?? null,
  revisionBefore: row.revision_before ?? null, revisionAfter: row.revision_after ?? null, observed: row.observed ?? null,
  outcome: row.outcome ?? null, errorCode: row.error_code ?? null, correlationId: row.correlation_id, occurredAt: iso(row.occurred_at) })

// Record fields a claim release or re-check may set.
const FIELDS = { commit: 'commit_sha', tree: 'tree_sha', chartDigest: 'chart_digest', valuesDigests: 'values_digests', environment: 'environment',
  sourceId: 'source_id', app: 'app_name', confirmedChartDigest: 'confirmed_chart_digest', objectSetDigest: 'object_set_digest',
  revision: 'revision', objects: 'objects' }
const JSON_FIELDS = new Set(['values_digests', 'objects'])
const EVENT_COLUMNS = ['id', 'installation', 'operation_id', 'deployment_id', 'tenant_id', 'cluster_id', 'cluster_uid', 'namespace', 'release_name',
  'event_type', 'action', 'actor_id', 'actor_display', 'service_account', 'service_account_uid', 'inputs', 'expected', 'anchor_name', 'anchor_uid',
  'token_jti', 'requested_seconds', 'actual_seconds', 'revision_before', 'revision_after', 'observed', 'outcome', 'error_code', 'correlation_id']
const JSON_EVENT = new Set(['inputs', 'expected', 'observed'])

function eventRow(installation, event) {
  return { id: randomUUID(), installation, operation_id: event.operationId, deployment_id: event.deploymentId ?? null, tenant_id: event.tenantId,
    cluster_id: event.clusterId, cluster_uid: event.clusterUid, namespace: event.namespace, release_name: event.release, event_type: event.type,
    action: event.action, actor_id: event.actorId, actor_display: event.actorDisplay, service_account: event.serviceAccount ?? null,
    service_account_uid: event.serviceAccountUid ?? null, inputs: event.inputs ?? null, expected: event.expected ?? null,
    anchor_name: event.anchorName ?? null, anchor_uid: event.anchorUid ?? null, token_jti: event.tokenJti ?? null,
    requested_seconds: event.requestedSeconds ?? null, actual_seconds: event.actualSeconds ?? null, revision_before: event.revisionBefore ?? null,
    revision_after: event.revisionAfter ?? null, observed: event.observed ?? null, outcome: event.outcome ?? null,
    error_code: event.errorCode ?? null, correlation_id: event.correlationId }
}

// The `interrupted` event of a record whose operation is not running in this process.
const interruptedEvent = (record, correlationId) => ({ operationId: record.claimingOperation, deploymentId: record.id, tenantId: record.tenantId,
  clusterId: record.clusterId, clusterUid: record.clusterUid, namespace: record.namespace, release: record.release, type: 'interrupted',
  action: Object.entries(TRANSITIONAL).find(([, state]) => state === record.state)?.[0] ?? 'recheck', actorId: 'console', actorDisplay: 'Console',
  revisionBefore: record.revision, outcome: 'needs_attention', errorCode: 'INTERRUPTED', correlationId })

// A preflight has exactly one durable outcome (v1.2.6 G3). Its outcome write is idempotent per operation: a retry after an
// unclear commit, or recovery of a start left without an outcome, never adds a second, contradictory one.
export const PREFLIGHT_OUTCOMES = Object.freeze(['preflight_completed', 'preflight_rejected'])
const ORPHAN_BATCH = 50

// Cleanup codes that end automatic anchor cleanup: the UID is unknown, or another object holds the name. Both need an
// administrator; the Console never deletes an anchor by name.
export const TERMINAL_CLEANUP = new Set(['anchor-unknown', 'uid-mismatch'])

// Folds anchor-related events of operations whose anchor is not yet observed absent into one entry per operation:
// { operationId, clusterId, anchorName, anchorUid (null when unknown), terminal }.
function foldAnchors(rows) {
  const byOperation = new Map()
  for (const row of rows) {
    const entry = byOperation.get(row.operation_id) ?? { operationId: row.operation_id, clusterId: row.cluster_id, clusterUid: row.cluster_uid,
      namespace: row.namespace, release: row.release_name, deploymentId: row.deployment_id ?? null, action: row.action, anchorName: null, anchorUid: null, terminal: false }
    if (row.anchor_name) entry.anchorName = row.anchor_name
    if (row.event_type === 'anchor_created' && row.anchor_uid) entry.anchorUid = row.anchor_uid
    if (row.event_type === 'cleanup_required' && TERMINAL_CLEANUP.has(row.error_code)) entry.terminal = true
    byOperation.set(row.operation_id, entry)
  }
  return [...byOperation.values()].filter(entry => entry.anchorName)
}

export function createPostgresLifecycleStore({ pool, installation }) {
  async function transaction(work) {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const result = await work(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }
  async function insertEvent(db, event) {
    const row = eventRow(installation, event)
    const values = EVENT_COLUMNS.map(column => (JSON_EVENT.has(column) && row[column] !== null ? JSON.stringify(row[column]) : row[column]))
    await db.query(`INSERT INTO ok_console.catalog_operation_events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})`, values)
  }
  const setters = (fields, offset) => {
    const columns = Object.entries(fields).filter(([key]) => FIELDS[key])
    return { sql: columns.map(([key], i) => `${FIELDS[key]} = $${offset + i}`).join(', '),
      values: columns.map(([key, value]) => (JSON_FIELDS.has(FIELDS[key]) ? JSON.stringify(value) : value)) }
  }

  return {
    async get(id) {
      const { rows: [row] } = await pool.query('SELECT * FROM ok_console.catalog_deployments WHERE installation = $1 AND id = $2', [installation, id])
      return recordOf(row) ?? null
    },
    async list(tenantId) {
      const { rows } = await pool.query(`SELECT * FROM ok_console.catalog_deployments WHERE installation = $1 AND tenant_id = $2
        ORDER BY namespace, release_name, created_at`, [installation, tenantId])
      return rows.map(recordOf)
    },
    async live({ tenantId, clusterUid, namespace, release }) {
      const { rows: [row] } = await pool.query(`SELECT * FROM ok_console.catalog_deployments WHERE installation = $1 AND tenant_id = $2
        AND cluster_uid = $3 AND namespace = $4 AND release_name = $5 AND state <> 'Uninstalled'`, [installation, tenantId, clusterUid, namespace, release])
      return recordOf(row) ?? null
    },
    async history(deploymentId) {
      const { rows } = await pool.query(`SELECT * FROM ok_console.catalog_operation_events WHERE installation = $1 AND deployment_id = $2 ORDER BY seq`,
        [installation, deploymentId])
      return rows.map(eventOf)
    },
    async rejected(tenantId, actorId) {
      const { rows } = await pool.query(`SELECT * FROM ok_console.catalog_operation_events WHERE installation = $1 AND tenant_id = $2
        AND event_type = 'preflight_rejected' AND ($3::text IS NULL OR actor_id = $3) ORDER BY seq DESC LIMIT 200`, [installation, tenantId, actorId ?? null])
      return rows.map(eventOf)
    },
    // Returns false when a preflight outcome was already recorded for the operation (nothing written).
    async event(event) {
      if (!PREFLIGHT_OUTCOMES.includes(event.type)) return insertEvent(pool, event)
      return transaction(async (db) => {
        // Serializes with an outcome write whose commit is still in flight, so its result is seen, never raced.
        await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-catalog-preflight:' || $1 || ':' || $2, 0))`, [installation, event.operationId])
        const { rowCount } = await db.query(`SELECT 1 FROM ok_console.catalog_operation_events WHERE installation = $1 AND operation_id = $2
          AND event_type = ANY($3::text[]) LIMIT 1`, [installation, event.operationId, PREFLIGHT_OUTCOMES])
        if (rowCount) return false
        await insertEvent(db, event)
        return true
      })
    },
    // Preflight starts without an outcome, oldest first (bounded); the caller skips operations still running here.
    async orphanedPreflights() {
      const { rows } = await pool.query(`SELECT * FROM ok_console.catalog_operation_events s WHERE s.installation = $1 AND s.event_type = 'preflight_started'
          AND NOT EXISTS (SELECT 1 FROM ok_console.catalog_operation_events o WHERE o.installation = $1 AND o.operation_id = s.operation_id
            AND o.event_type = ANY($2::text[]))
        ORDER BY s.seq LIMIT ${ORPHAN_BATCH}`, [installation, PREFLIGHT_OUTCOMES])
      return rows.map(row => ({ ...eventOf(row), tenantId: row.tenant_id }))
    },
    // First install: a new record, or the retry of a Failed one (no release left). Conflicts: `in-progress` (claimed) or
    // `exists` (a live record holds the identity).
    async claimInstall(deployment, event) {
      return transaction(async (db) => {
        const inserted = await db.query(`INSERT INTO ok_console.catalog_deployments (id, installation, tenant_id, cluster_id, cluster_uid, namespace,
            release_name, source_id, app_name, environment, state, claiming_operation, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Installing', $11, $12)
          ON CONFLICT (installation, tenant_id, cluster_uid, namespace, release_name) WHERE state <> 'Uninstalled' DO NOTHING RETURNING *`,
        [deployment.id, installation, deployment.tenantId, deployment.clusterId, deployment.clusterUid, deployment.namespace, deployment.release,
          deployment.sourceId, deployment.app, deployment.environment ?? null, event.operationId, deployment.createdBy])
        let row = inserted.rows[0]
        if (!row) {
          const retried = await db.query(`UPDATE ok_console.catalog_deployments SET state = 'Installing', claiming_operation = $6, source_id = $7,
              app_name = $8, environment = $9, changed_at = clock_timestamp()
            WHERE installation = $1 AND tenant_id = $2 AND cluster_uid = $3 AND namespace = $4 AND release_name = $5 AND state = 'Failed'
              AND claiming_operation IS NULL RETURNING *`, [installation, deployment.tenantId, deployment.clusterUid, deployment.namespace,
            deployment.release, event.operationId, deployment.sourceId, deployment.app, deployment.environment ?? null])
          row = retried.rows[0]
        }
        if (!row) {
          const { rows: [held] } = await db.query(`SELECT state FROM ok_console.catalog_deployments WHERE installation = $1 AND tenant_id = $2
            AND cluster_uid = $3 AND namespace = $4 AND release_name = $5 AND state <> 'Uninstalled'`, [installation, deployment.tenantId,
            deployment.clusterUid, deployment.namespace, deployment.release])
          return { conflict: held && TRANSITIONAL_STATES.includes(held.state) ? 'in-progress' : 'exists' }
        }
        await insertEvent(db, { ...event, deploymentId: row.id })
        return { record: recordOf(row) }
      })
    },
    // Upgrade or uninstall: Deployed → transitional, only when unclaimed.
    async claim(deploymentId, action, event) {
      return transaction(async (db) => {
        const { rows: [row] } = await db.query(`UPDATE ok_console.catalog_deployments SET state = $3, claiming_operation = $4, changed_at = clock_timestamp()
          WHERE installation = $1 AND id = $2 AND state = 'Deployed' AND claiming_operation IS NULL RETURNING *`,
        [installation, deploymentId, TRANSITIONAL[action], event.operationId])
        if (!row) return { conflict: 'in-progress' }
        await insertEvent(db, { ...event, deploymentId })
        return { record: recordOf(row) }
      })
    },
    // Ends the claim of `operationId` with the outcome event. False when the claim is no longer held.
    async finish(deploymentId, operationId, { state, fields = {} }, event) {
      return transaction(async (db) => {
        const set = setters(fields, 5)
        const { rowCount } = await db.query(`UPDATE ok_console.catalog_deployments SET state = $3, claiming_operation = NULL,
            changed_at = clock_timestamp()${set.sql ? `, ${set.sql}` : ''}
          WHERE installation = $1 AND id = $2 AND claiming_operation = $4`, [installation, deploymentId, state, operationId, ...set.values])
        if (rowCount !== 1) return false
        await insertEvent(db, { ...event, deploymentId })
        return true
      })
    },
    // A re-check resolves NeedsAttention only; the recheck event is written either way.
    async resolve(deploymentId, { state, fields = {} }, event) {
      return transaction(async (db) => {
        const set = setters(fields, 4)
        const { rowCount } = await db.query(`UPDATE ok_console.catalog_deployments SET state = $3, changed_at = clock_timestamp()${set.sql ? `, ${set.sql}` : ''}
          WHERE installation = $1 AND id = $2 AND state = 'NeedsAttention' AND claiming_operation IS NULL`, [installation, deploymentId, state, ...set.values])
        await insertEvent(db, { ...event, deploymentId })
        return rowCount === 1
      })
    },
    // Transitional records whose operation is not running here become NeedsAttention with an `interrupted` event.
    async interrupt(running, correlationId) {
      const { rows } = await pool.query(`SELECT * FROM ok_console.catalog_deployments WHERE installation = $1 AND state = ANY($2::text[])`,
        [installation, TRANSITIONAL_STATES])
      let count = 0
      for (const record of rows.map(recordOf).filter(item => !running.has(item.claimingOperation))) {
        const done = await transaction(async (db) => {
          const { rowCount } = await db.query(`UPDATE ok_console.catalog_deployments SET state = 'NeedsAttention', claiming_operation = NULL,
            changed_at = clock_timestamp() WHERE installation = $1 AND id = $2 AND claiming_operation = $3`, [installation, record.id, record.claimingOperation])
          if (rowCount === 1) await insertEvent(db, interruptedEvent(record, correlationId))
          return rowCount === 1
        })
        if (done) count += 1
      }
      return count
    },
    // Operations with a journaled anchor that is not yet observed absent (see foldAnchors).
    async openAnchors() {
      const { rows } = await pool.query(`SELECT operation_id, cluster_id, cluster_uid, namespace, release_name, deployment_id, action, event_type,
          anchor_name, anchor_uid, error_code
        FROM ok_console.catalog_operation_events e
        WHERE e.installation = $1 AND e.event_type IN ('operation_started', 'preflight_started', 'recheck', 'anchor_created', 'cleanup_required')
          AND e.operation_id IN (SELECT s.operation_id FROM ok_console.catalog_operation_events s WHERE s.installation = $1
            AND s.anchor_name IS NOT NULL AND s.event_type IN ('operation_started', 'preflight_started', 'recheck'))
          AND NOT EXISTS (SELECT 1 FROM ok_console.catalog_operation_events a WHERE a.installation = $1
            AND a.operation_id = e.operation_id AND a.event_type = 'anchor_absent')
        ORDER BY seq`, [installation])
      return foldAnchors(rows)
    },
  }
}

export function createMemoryLifecycleStore({ installation = 'memory' } = {}) {
  const records = new Map()
  const events = []
  let seq = 0
  const now = () => new Date().toISOString()
  const push = (event) => events.push({ ...eventRow(installation, event), seq: ++seq, occurred_at: now() })
  const liveRow = ({ tenantId, clusterUid, namespace, release }) => [...records.values()].find(row => row.tenant_id === tenantId &&
    row.cluster_uid === clusterUid && row.namespace === namespace && row.release_name === release && row.state !== 'Uninstalled')
  const apply = (row, fields) => { for (const [key, value] of Object.entries(fields)) if (FIELDS[key]) row[FIELDS[key]] = structuredClone(value) }
  return {
    records, events,
    async get(id) { return recordOf(records.get(id)) ?? null },
    async list(tenantId) { return [...records.values()].filter(row => row.tenant_id === tenantId).map(recordOf) },
    async live(identity) { return recordOf(liveRow(identity)) ?? null },
    async history(deploymentId) { return events.filter(row => row.deployment_id === deploymentId).map(eventOf) },
    async rejected(tenantId, actorId) {
      return events.filter(row => row.tenant_id === tenantId && row.event_type === 'preflight_rejected' && (!actorId || row.actor_id === actorId)).reverse().map(eventOf)
    },
    async event(event) {
      if (!PREFLIGHT_OUTCOMES.includes(event.type)) { push(event); return }
      if (events.some(row => row.operation_id === event.operationId && PREFLIGHT_OUTCOMES.includes(row.event_type))) return false
      push(event)
      return true
    },
    async orphanedPreflights() {
      const closed = new Set(events.filter(row => PREFLIGHT_OUTCOMES.includes(row.event_type)).map(row => row.operation_id))
      return events.filter(row => row.event_type === 'preflight_started' && !closed.has(row.operation_id)).slice(0, ORPHAN_BATCH)
        .map(row => ({ ...eventOf(row), tenantId: row.tenant_id }))
    },
    async claimInstall(deployment, event) {
      let row = liveRow(deployment)
      if (row && row.state === 'Failed' && !row.claiming_operation) {
        Object.assign(row, { state: 'Installing', claiming_operation: event.operationId, source_id: deployment.sourceId, app_name: deployment.app,
          environment: deployment.environment ?? null, changed_at: now() })
      } else if (row) return { conflict: TRANSITIONAL_STATES.includes(row.state) ? 'in-progress' : 'exists' }
      else {
        row = { id: deployment.id, tenant_id: deployment.tenantId, cluster_id: deployment.clusterId, cluster_uid: deployment.clusterUid,
          namespace: deployment.namespace, release_name: deployment.release, source_id: deployment.sourceId, app_name: deployment.app,
          environment: deployment.environment ?? null, values_digests: [], objects: [], state: 'Installing', claiming_operation: event.operationId,
          created_by: deployment.createdBy, created_at: now(), changed_at: now() }
        records.set(row.id, row)
      }
      push({ ...event, deploymentId: row.id })
      return { record: recordOf(row) }
    },
    async claim(deploymentId, action, event) {
      const row = records.get(deploymentId)
      if (!row || row.state !== 'Deployed' || row.claiming_operation) return { conflict: 'in-progress' }
      Object.assign(row, { state: TRANSITIONAL[action], claiming_operation: event.operationId, changed_at: now() })
      push({ ...event, deploymentId })
      return { record: recordOf(row) }
    },
    async finish(deploymentId, operationId, { state, fields = {} }, event) {
      const row = records.get(deploymentId)
      if (!row || row.claiming_operation !== operationId) return false
      Object.assign(row, { state, claiming_operation: null, changed_at: now() })
      apply(row, fields)
      push({ ...event, deploymentId })
      return true
    },
    async resolve(deploymentId, { state, fields = {} }, event) {
      const row = records.get(deploymentId)
      const ok = Boolean(row && row.state === 'NeedsAttention' && !row.claiming_operation)
      if (ok) { Object.assign(row, { state, changed_at: now() }); apply(row, fields) }
      push({ ...event, deploymentId })
      return ok
    },
    async interrupt(running, correlationId) {
      let count = 0
      for (const row of records.values()) {
        if (!TRANSITIONAL_STATES.includes(row.state) || running.has(row.claiming_operation)) continue
        const record = recordOf(row)
        Object.assign(row, { state: 'NeedsAttention', claiming_operation: null, changed_at: now() })
        push(interruptedEvent(record, correlationId))
        count += 1
      }
      return count
    },
    async openAnchors() {
      const open = new Set(events.filter(row => row.anchor_name && ['operation_started', 'preflight_started', 'recheck'].includes(row.event_type)).map(row => row.operation_id))
      for (const row of events) if (row.event_type === 'anchor_absent') open.delete(row.operation_id)
      return foldAnchors(events.filter(row => open.has(row.operation_id) &&
        ['operation_started', 'preflight_started', 'recheck', 'anchor_created', 'cleanup_required'].includes(row.event_type)))
    },
  }
}
