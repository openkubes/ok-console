import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { LocalUsersError, type AccessAssignment, type AssignmentList, type createLocalUsersClient, type Directory, type LocalUser } from './localUsersClient'

type Client = ReturnType<typeof createLocalUsersClient>
type Identity = { key: string, method: 'Local' | 'OIDC', identityId: string, label: string }
const formatTime = (value?: string) => value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'
const STATE_CLASS: Record<AccessAssignment['state'], string> = { Applied: 'status-ready', Pending: 'status-pending', Failed: 'status-failed', Revoked: 'status-unknown' }

// ADR-046 amendment (GitOps optional, I2a): a Super Admin grants a user a bounded preset in one namespace of a native
// cluster. The Console writer creates the ServiceAccount and RoleBinding; Kubernetes RBAC stays the authority. Records
// owned by the declarative (file/GitOps) mapping are shown read-only in the directory and cannot be changed here.
export function AccessAssignments({ client, users, directory, onSessionEnded }: {
  client: Client, users: LocalUser[], directory?: Directory, onSessionEnded: () => void,
}) {
  const [list, setList] = useState<AssignmentList | null>()
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const [busy, setBusy] = useState<string>()
  const [assigning, setAssigning] = useState(false)
  const [confirming, setConfirming] = useState<AccessAssignment>()
  const identities: Identity[] = [
    ...users.filter(user => user.enabled).map(user => ({ key: `Local:${user.id}`, method: 'Local' as const, identityId: user.id, label: `${user.username} (Local)` })),
    ...(directory?.federated ?? []).map(subject => ({ key: `OIDC:${subject.identityId}`, method: 'OIDC' as const, identityId: subject.identityId,
      label: `${subject.displayName} (${subject.providerId})` })),
  ]
  const nameOf = (item: AccessAssignment) => identities.find(identity => identity.method === item.method && identity.identityId === item.identityId)?.label
    ?? `${item.method} identity ${item.identityId}`
  const [identity, setIdentity] = useState('')
  const [clusterId, setClusterId] = useState('')
  const [namespace, setNamespace] = useState('')

  const fail = useCallback((failure: unknown) => {
    if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
    setMessage({ text: failure instanceof Error ? failure.message : 'Cluster access is unavailable.', error: true })
  }, [onSessionEnded])
  const load = useCallback(async () => {
    try { setList((await client.assignments()) ?? null) } catch (failure) { setList(null); fail(failure) }
  }, [client, fail])
  useEffect(() => { void load() }, [load])

  if (list === undefined || list === null) return list === null && message ? <section className="panel local-users-section" aria-labelledby="cluster-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin</span><h2 id="cluster-access-title">Cluster access</h2></div></div>
    <p className="local-users-error" role="alert">{message.text}</p></section> : null

  const writable = list.clusters.filter(cluster => cluster.writer !== 'NotConfigured')
  const cluster = list.clusters.find(item => item.clusterId === clusterId)
  const assign = async (event: FormEvent) => {
    event.preventDefault()
    const who = identities.find(item => item.key === identity)
    if (!who || !cluster || !namespace) return setMessage({ text: 'Choose a user, a cluster and a namespace.', error: true })
    setBusy('assign'); setMessage(undefined)
    try {
      const { assignment, applied } = await client.assign({ method: who.method, identityId: who.identityId, clusterId: cluster.clusterId, namespace, preset: 'Viewer' })
      setMessage(applied ? { text: `${who.label} can now view ${namespace} on ${assignment.clusterName}. They download a native kubeconfig from the cluster page.`, error: false }
        : { text: `The assignment failed on ${assignment.clusterName}: ServiceAccount ${assignment.targetStatus.serviceAccount ?? 'unknown'}, RoleBinding ${assignment.targetStatus.roleBinding ?? 'unknown'}. No access was granted.`, error: true })
      if (applied) { setIdentity(''); setClusterId(''); setNamespace(''); setAssigning(false) }
    } catch (failure) { fail(failure) } finally { setBusy(undefined); await load() }
  }
  const revoke = async (item: AccessAssignment) => {
    setBusy(item.id); setMessage(undefined)
    try {
      const { revoked, assignment } = await client.revokeAssignment(item.id)
      setMessage(revoked ? { text: `Revoked access of ${nameOf(item)} on ${item.clusterName}. Its kubeconfigs stopped working.`, error: false }
        : { text: `Revocation is not confirmed yet: RoleBinding ${assignment.targetStatus.roleBinding ?? 'unknown'}, ServiceAccount ${assignment.targetStatus.serviceAccount ?? 'unknown'}. Try again.`, error: true })
    } catch (failure) { fail(failure) } finally { setBusy(undefined); setConfirming(undefined); await load() }
  }
  const live = list.assignments.filter(item => item.state !== 'Revoked')
  const revokedCount = list.assignments.length - live.length

  return <section className="panel local-users-section" aria-labelledby="cluster-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin · {live.length} active</span><h2 id="cluster-access-title">Cluster access</h2></div>
      {writable.length > 0 && <button type="button" className="primary-button" aria-expanded={assigning} onClick={() => { setAssigning(!assigning); setMessage(undefined) }}>{assigning ? 'Cancel' : 'Assign access'}</button>}</div>
    <p>Grant a user the Viewer preset (read workloads, logs and events) in one namespace of a native cluster. The Console creates a dedicated ServiceAccount and RoleBinding through the cluster's bounded writer; Kubernetes RBAC stays the authority. Access defined in the declarative mapping takes precedence and is changed there.</p>
    {writable.length === 0 && <p className="local-users-hint" role="note">{list.clusters.length === 0
      ? 'No native cluster is configured for direct access management.'
      : 'Read-only: no cluster has a Console writer configured. Existing assignments are listed below; ask the cluster owner to configure a writer to grant or revoke access here.'}</p>}
    {assigning && <form className="local-users-form local-users-create" onSubmit={assign} aria-label="Assign cluster access">
      <label><span>User</span><select value={identity} onChange={event => setIdentity(event.target.value)} required>
        <option value="">Choose a user…</option>{identities.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label>
      <label><span>Cluster</span><select value={clusterId} onChange={event => { setClusterId(event.target.value); setNamespace('') }} required>
        <option value="">Choose a cluster…</option>{writable.map(item => <option key={item.clusterId} value={item.clusterId} disabled={item.writer !== 'Ready'}>
          {item.clusterName}{item.writer === 'Ready' ? '' : ' (writer not ready)'}</option>)}</select></label>
      <label><span>Namespace</span><select value={namespace} onChange={event => setNamespace(event.target.value)} required disabled={!cluster}>
        <option value="">Choose a namespace…</option>{(cluster?.namespaces ?? []).map(item => <option key={item} value={item}>{item}</option>)}</select></label>
      <label><span>Preset</span><select value="Viewer" disabled aria-describedby="preset-help"><option>Viewer</option></select></label>
      <p id="preset-help" className="local-users-hint">Viewer is the only preset in this release.</p>
      <div><button type="submit" className="primary-button" disabled={busy === 'assign'}>{busy === 'assign' ? 'Assigning…' : 'Assign access'}</button></div>
    </form>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-note'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    {live.length === 0 ? <p className="local-users-hint">No Console-owned cluster access yet.</p>
      : <div className="local-users-table" role="region" aria-label="Console-owned cluster access" tabIndex={0}><table>
        <thead><tr><th scope="col">User</th><th scope="col">Cluster</th><th scope="col">Namespace</th><th scope="col">Preset</th><th scope="col">State</th><th scope="col">Created</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{live.map(item => {
          const canWrite = list.clusters.find(entry => entry.clusterId === item.clusterId)?.writer === 'Ready'
          return <tr key={item.id}>
            <th scope="row">{nameOf(item)}<small>ServiceAccount {item.serviceAccount}</small></th>
            <td>{item.clusterName}</td><td>{item.namespace}</td><td>{item.preset}</td>
            <td><span className={`status ${STATE_CLASS[item.state]}`}>{item.state}</span>
              {item.state === 'Failed' && <small>ServiceAccount {item.targetStatus.serviceAccount ?? '—'}, RoleBinding {item.targetStatus.roleBinding ?? '—'}</small>}</td>
            <td>{formatTime(item.createdAt)}</td>
            <td>{canWrite && <button type="button" className="secondary-button" disabled={busy !== undefined} aria-label={`Revoke access of ${nameOf(item)} on ${item.clusterName}`}
              onClick={() => setConfirming(item)}>Revoke</button>}</td>
          </tr>
        })}</tbody>
      </table></div>}
    {revokedCount > 0 && <p className="local-users-hint">{revokedCount} revoked {revokedCount === 1 ? 'assignment is' : 'assignments are'} kept for audit.</p>}
    {confirming && <div className="local-users-confirm" role="alertdialog" aria-labelledby="revoke-assignment-title">
      <p id="revoke-assignment-title">Revoke access of {nameOf(confirming)} to {confirming.namespace} on {confirming.clusterName}? The RoleBinding and ServiceAccount are deleted; kubeconfigs using them stop working.</p>
      <button type="button" className="secondary-button local-users-danger" disabled={busy !== undefined} onClick={() => revoke(confirming)}>Revoke access</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</button>
    </div>}
  </section>
}
