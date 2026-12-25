import { X509Certificate } from 'node:crypto'
import { DEFAULT_STALE_AFTER_MS, normalizeOpenKubesObservedState } from '../adapters/openKubesObservedState.mjs'
import { readHostingObservation } from '../ok162Pilot.mjs'
import { OUTBOUND_OBSERVATION_PATH } from './settings.mjs'

// Matches the Producer's Outbound body cap and the Pull response limit: the default resource inventory fits in 4 MiB.
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2'

export const liveCertificate = (certificate) => Date.parse(certificate.validFrom) <= Date.now() &&
  Date.parse(certificate.validTo) > Date.now()

export const outboundClientCertificate = (certificate) => !certificate.ca &&
  certificate.keyUsage?.includes(CLIENT_AUTH) && certificate.verify(certificate.publicKey) && liveCertificate(certificate) &&
  Date.parse(certificate.validTo) <= Date.now() + 31 * 86400_000

export function outboundSource(row, now = Date.now()) {
  return { async readSnapshot() {
    const stored = row.outbound_snapshot
    if (!stored) throw new Error('No observed state received.')
    const stale = now - Date.parse(stored.observedAt) > DEFAULT_STALE_AFTER_MS ||
      now - Date.parse(stored.evidence[0].observedAt) > DEFAULT_STALE_AFTER_MS
    const inventory = stored.workloadInventory
    const resources = stored.resourceInventory
    const vms = stored.virtualMachineInventory
    // The last pushed VM inventory is replayed; observed rows outside the freshness window are marked stale.
    const vmStale = vms?.status === 'observed' && (stale || !(now - Date.parse(vms.observedAt) <= DEFAULT_STALE_AFTER_MS))
    return { ...stored, sourceHealth: { freshness: stale ? 'Stale' : 'Current' },
      ...(inventory && !stale && inventory.status === 'observed' && now - Date.parse(inventory.observedAt) <= DEFAULT_STALE_AFTER_MS
        ? { workloadInventory: inventory } : { workloadInventory: undefined }),
      // A replayed resource inventory is released only while it is current; otherwise it is reported unavailable.
      ...(resources ? { resourceInventory: !stale && resources.status === 'observed' && now - Date.parse(resources.observedAt) <= DEFAULT_STALE_AFTER_MS
        ? resources : { schema: resources.schema, clusterId: resources.clusterId, status: 'unavailable' } } : { resourceInventory: undefined }),
      virtualMachineInventory: vmStale ? { ...vms, stale: true } : vms }
  } }
}

async function body(request) {
  let bytes = 0
  const chunks = []
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > MAX_SNAPSHOT_BYTES) return null
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export const createOutboundReceiver = ({ store, settings }) => async (request, response) => {
  const end = (status) => response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Length': 0 }).end()
  if (request.method !== 'POST' || request.url !== OUTBOUND_OBSERVATION_PATH) return end(404)
  if (!request.socket.encrypted || !request.socket.getPeerCertificate()?.raw) return end(403)
  let row, candidate, proof, payload
  const peer = new X509Certificate(request.socket.getPeerCertificate().raw)
  if (!liveCertificate(peer)) return end(403)
  try { row = await store.outboundPeer(peer.fingerprint256) } catch { return end(503) }
  if (!row || row.environment_id !== settings.environmentId || row.tenant_id !== settings.tenantId) return end(403)
  if (request.headers['content-type'] !== 'application/json; profile="observed.openkubes.io/v0alpha2"') return end(415)
  try {
    payload = await body(request)
    if (!payload) return end(413)
    if (payload.data?.clusterIdentity?.schema !== 'openkubes.cluster-identity/v1' ||
      payload.data.clusterIdentity.kubeSystemUid !== row.cluster_uid) return end(403)
    candidate = normalizeOpenKubesObservedState(payload)
    const clusterName = row.outbound_cluster_name ?? row.route_id
    const clusterId = `cluster-${clusterName}`
    const evidenceId = `ev-${clusterName}-hosting-state`
    proof = await readHostingObservation({ readSnapshot: async () => candidate }, { evidence: [] }, { evidenceId }, true, {
      clusterId, clusterName, environment: row.environment_id, tenant: row.tenant_id, evidenceId,
      profile: 'Kubernetes observation', includeVMInventory: true,
    })
    // The default resource inventory has no per-namespace or per-Deployment scope: the closed normalizers decide what
    // is accepted and R1 decides what each session sees. A pushed inventory that does not survive normalization
    // (oversize, open fields, credentials, another cluster) is rejected rather than silently dropped.
    if (proof?.freshness !== 'Current' || (payload.data.resourceInventory !== undefined && !proof.resourceInventory)) return end(422)
  } catch { return end(400) }
  const snapshot = { environment: candidate.environment, clusters: [proof.cluster], evidence: [proof.evidence],
    observedAt: proof.observedAt, sourceRevision: proof.sourceRevision, workloadInventory: proof.workloadInventory,
    ...(proof.resourceInventory ? { resourceInventory: proof.resourceInventory } : {}),
    ...(proof.virtualMachineInventory ? { virtualMachineInventory: proof.virtualMachineInventory } : {}) }
  try { return end(await store.receiveOutbound(row.intent_id, peer.fingerprint256, snapshot) ? 204 : 409) } catch { return end(503) }
}
