import type { ReactNode } from 'react'
import { READINESS_REASONS, reasonSentence } from './clusterReadinessText'
import type { AssignableCluster, ReadinessAction, ReadinessState } from './localUsersClient'

// UAM-3a (ADR-Platform-052 §16): Native Access readiness of every activated cluster (Local, Pull, Outbound), with the
// reason and the next step. Plain language; the server codes are stable.
const STATE_TEXT: Record<ReadinessState, string> = {
  Ready: 'Ready', NotSetUp: 'Not set up', WaitingForApproval: 'Waiting for approval', Degraded: 'Degraded',
}
const STATE_CLASS: Record<ReadinessState, string> = {
  Ready: 'status-ready', NotSetUp: 'status-unknown', WaitingForApproval: 'status-pending', Degraded: 'status-failed',
}
const ACTION_TEXT: Record<ReadinessAction, string> = {
  setup: 'Next step: the cluster owner runs the access setup for this cluster, then a Super Admin approves its credentials.',
  renew: 'Next step: renew the credentials. The cluster owner runs the access setup again; nothing else changes.',
  approve: 'Next step: a Super Admin reviews the submitted fingerprints and approves or rejects them.',
  egress: 'Next step: the operator allows the Console to reach this API server (network policy egress). The Console never changes network policy.',
  owner: 'Next step: the cluster owner checks the registration and the access setup of this cluster.',
  none: '',
}

export function ClusterReadinessList({ clusters, actions }: { clusters: AssignableCluster[], actions?: (cluster: AssignableCluster) => ReactNode }) {
  if (!clusters.length) return <p className="local-users-hint" role="note">No activated cluster yet. Register a cluster first; the Local Cluster appears when its observation is available.</p>
  return <ul className="local-users-clusters cluster-readiness" aria-label="Clusters">{clusters.map(item => {
    const state = item.state ?? (item.writer === 'Ready' ? 'Ready' : 'Degraded')
    return <li key={item.clusterId} aria-label={`${item.clusterName}: ${STATE_TEXT[state]}`}>
      <strong>{item.clusterName}</strong>
      {item.binding && <span className="cluster-readiness-binding">{' · '}{item.binding === 'Local' ? 'Local Cluster' : `${item.binding} registration`}</span>}
      {' · '}<span className={`status ${STATE_CLASS[state]}`}>{STATE_TEXT[state]}</span>
      {item.source && <small>{item.source === 'Console' ? 'Credentials managed by the Console' : 'Credentials from the profile file'}</small>}
      {state !== 'NotSetUp' && <small>Full administration: {item.fullAdministration ? 'enabled by cluster owner' : 'not enabled'}</small>}
      {!item.reasons && item.writer === 'NotConfigured' && <small>{READINESS_REASONS['writer-not-configured']}</small>}
      {(item.reasons ?? []).map((reason, index) => <small key={`${reason.reason}-${index}`}>{reasonSentence(reason)}</small>)}
      {item.action && item.action !== 'none' && <small className="cluster-readiness-action">{ACTION_TEXT[item.action]}{item.action === 'egress' && item.apiServer ? ` API server: ${item.apiServer}` : ''}</small>}
      {actions?.(item)}
    </li>
  })}</ul>
}
