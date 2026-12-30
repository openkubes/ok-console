import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { LocalUsersError, type AccessAssignment, type AccessLevel, type AssignmentList, type createLocalUsersClient, type Directory, type LocalUser } from './localUsersClient'

type Client = ReturnType<typeof createLocalUsersClient>
type Identity = { key: string, method: 'Local' | 'OIDC', identityId: string, label: string }
const STATE_CLASS: Record<AccessAssignment['state'], string> = { Applied: 'status-ready', Pending: 'status-pending', Failed: 'status-failed', Revoked: 'status-unknown' }
const ALL = 'All namespaces (except protected)'

const LEVEL_HELP: Record<AccessLevel, string> = {
  Viewer: 'Read workloads, pods, logs, services, config and events. No changes and no Secrets.',
  Editor: 'Viewer plus create, change, scale, restart and delete workloads, services, config and Secrets with kubectl.',
}
// Plain-language reasons for a namespace that is not bound (server codes from the reconcile).
const REASONS: Record<string, string> = {
  protected: 'protected namespace',
  'pod-security-not-restricted': 'Editor needs Pod Security "restricted" on the namespace',
  'default-service-account-has-grants': 'Editor is unsafe here: the default ServiceAccount has RBAC grants',
  'service-account-has-grants': 'Editor is unsafe here: a ServiceAccount of this namespace has RBAC grants',
  'namespace-replaced': 'The namespace was deleted and created again: remove and reassign this access',
  'service-account-missing': 'Its ServiceAccount was deleted or replaced outside the Console: remove and reassign this access',
  'bindings-unreadable': 'Editor is unsafe here: the cluster bindings could not be checked',
  'namespace-not-found': 'namespace not found',
  terminating: 'namespace is being deleted',
  'removal-unconfirmed': 'removal not confirmed yet',
}
const reasonText = (reason?: string) => reason ? REASONS[reason] ?? reason : ''

// ADR-046 amendment (final access model): a Super Admin gives a user a Kubernetes access level (Viewer or Editor) on a
// cluster, in chosen namespaces or in all namespaces except the protected ones. The Console writer creates one
// ServiceAccount per user and cluster and one RoleBinding per namespace; Kubernetes RBAC stays the authority. "Remove
// access" deletes those bindings; "Revoke kubeconfigs" only invalidates downloaded kubeconfigs and keeps the access.
export function AccessAssignments({ client, users, directory, onSessionEnded, onLoaded }: {
  client: Client, users: LocalUser[], directory?: Directory, onSessionEnded: () => void,
  /** UAM-1 M4: every loaded list (null when unavailable), so the Console access panel can show it per user, read-only. */
  onLoaded?: (list: AssignmentList | null) => void,
}) {
  const [list, setList] = useState<AssignmentList | null>()
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const [busy, setBusy] = useState<string>()
  const [assigning, setAssigning] = useState(false)
  const [confirming, setConfirming] = useState<{ kind: 'remove', item: AccessAssignment } | { kind: 'revoke', user: LocalUser }>()
  const identities: Identity[] = [
    ...users.filter(user => user.enabled).map(user => ({ key: `Local:${user.id}`, method: 'Local' as const, identityId: user.id, label: `${user.username} (Local)` })),
    ...(directory?.federated ?? []).map(subject => ({ key: `OIDC:${subject.identityId}`, method: 'OIDC' as const, identityId: subject.identityId,
      label: `${subject.displayName} (${subject.providerId})` })),
  ]
  const nameOf = (item: { method: string, identityId: string }) => identities.find(identity => identity.method === item.method && identity.identityId === item.identityId)?.label
    ?? users.find(user => item.method === 'Local' && user.id === item.identityId)?.username ?? `${item.method} identity ${item.identityId}`
  const [identity, setIdentity] = useState('')
  const [clusterId, setClusterId] = useState('')
  const [all, setAll] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [level, setLevel] = useState<AccessLevel>('Viewer')

  const fail = useCallback((failure: unknown) => {
    if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
    setMessage({ text: failure instanceof Error ? failure.message : 'Cluster access is unavailable.', error: true })
  }, [onSessionEnded])
  const load = useCallback(async () => {
    try { const loaded = (await client.assignments()) ?? null; setList(loaded); onLoaded?.(loaded) } catch (failure) { setList(null); onLoaded?.(null); fail(failure) }
  }, [client, fail, onLoaded])
  useEffect(() => { void load() }, [load])

  if (list === undefined || list === null) return list === null && message ? <section className="panel local-users-section" aria-labelledby="cluster-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin</span><h2 id="cluster-access-title">Cluster access</h2></div></div>
    <p className="local-users-error" role="alert">{message.text}</p></section> : null

  const writable = list.clusters.filter(cluster => cluster.writer !== 'NotConfigured')
  const cluster = list.clusters.find(item => item.clusterId === clusterId)
  const reset = () => { setIdentity(''); setClusterId(''); setAll(false); setSelected([]); setLevel('Viewer') }
  const assign = async (event: FormEvent) => {
    event.preventDefault()
    const who = identities.find(item => item.key === identity)
    if (!who || !cluster || (!all && !selected.length)) return setMessage({ text: 'Choose a user, a cluster and at least one namespace.', error: true })
    setBusy('assign'); setMessage(undefined)
    try {
      const { assignments, applied } = await client.assign({ method: who.method, identityId: who.identityId, clusterId: cluster.clusterId, level,
        ...(all ? { allNamespaces: true as const } : { namespaces: selected }) })
      const where = all ? 'all namespaces except protected ones' : selected.join(', ')
      setMessage(applied ? { text: `${who.label} now has ${level} access in ${where} on ${cluster.clusterName}. They download a kubeconfig from the cluster page.`, error: false }
        : { text: `Access could not be applied on ${cluster.clusterName} (${assignments.filter(item => item.state === 'Failed').map(item => item.namespace ?? ALL).join(', ') || 'ServiceAccount'}). Nothing was granted there.`, error: true })
      if (applied) { reset(); setAssigning(false) }
    } catch (failure) { fail(failure) } finally { setBusy(undefined); await load() }
  }
  const remove = async (item: AccessAssignment) => {
    setBusy(item.id); setMessage(undefined)
    try {
      const { revoked, assignment } = await client.revokeAssignment(item.id)
      const pending = assignment.namespaces.filter(entry => entry.reason === 'removal-unconfirmed').map(entry => entry.name)
      setMessage(revoked ? { text: `Removed ${item.level} access of ${nameOf(item)} in ${item.namespace ?? 'all namespaces'} on ${item.clusterName}.`, error: false }
        : { text: `Removal is not confirmed yet${pending.length ? ` in ${pending.join(', ')}` : ''}. Try again.`, error: true })
    } catch (failure) { fail(failure) } finally { setBusy(undefined); setConfirming(undefined); await load() }
  }
  // Revoke kubeconfigs: every active native kubeconfig of the user; their access (assignments) stays.
  const revokeKubeconfigs = async (user: LocalUser) => {
    setBusy(`revoke:${user.id}`); setMessage(undefined)
    try {
      const { credentials } = await client.credentials(user.id)
      const active = credentials.filter(item => item.kind === 'native' && ['Active', 'Pending'].includes(item.state))
      for (const item of active) await client.revokeCredential(user.id, item.grantId)
      setMessage({ text: active.length ? `Revocation of ${active.length} kubeconfig${active.length === 1 ? '' : 's'} of ${user.username} was requested. Their access is unchanged; they can download a new kubeconfig.`
        : `${user.username} has no active native kubeconfigs.`, error: false })
    } catch (failure) { fail(failure) } finally { setBusy(undefined); setConfirming(undefined) }
  }
  const live = list.assignments.filter(item => item.state !== 'Revoked')
  const revokedCount = list.assignments.length - live.length
  const groups = [...new Map(live.map(item => [`${item.method}:${item.identityId}`, item])).values()].map(first => ({
    key: `${first.method}:${first.identityId}`, method: first.method, identityId: first.identityId, label: nameOf(first),
    clusters: [...new Set(live.filter(item => item.method === first.method && item.identityId === first.identityId).map(item => item.clusterId))].map(id => ({
      clusterId: id, items: live.filter(item => item.method === first.method && item.identityId === first.identityId && item.clusterId === id)
        .sort((a, b) => (a.namespace ?? '').localeCompare(b.namespace ?? '')) })),
  }))
  const toggle = (name: string) => setSelected(current => current.includes(name) ? current.filter(item => item !== name) : [...current, name].sort())
  const editorBlocked = level === 'Editor' && !all && selected.some(name => cluster?.namespaces.find(item => item.name === name)?.editor === false)

  return <section className="panel local-users-section" aria-labelledby="cluster-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin · {live.length} active</span><h2 id="cluster-access-title">Cluster access</h2></div>
      {writable.length > 0 && <button type="button" className="primary-button" aria-expanded={assigning} onClick={() => { setAssigning(!assigning); setMessage(undefined) }}>{assigning ? 'Cancel' : 'Assign access'}</button>}</div>
    <p>Give a Developer Viewer or Editor access in chosen namespaces of a cluster, or in all namespaces except protected ones. Kubernetes RBAC stays the authority: the kubeconfig grants exactly this access. Access defined in the declarative mapping takes precedence and is changed there.</p>
    <ul className="local-users-clusters" aria-label="Clusters">{list.clusters.map(item => <li key={item.clusterId}>
      <strong>{item.clusterName}</strong>{' · '}{item.writer === 'Ready' ? 'access management ready' : item.writer === 'NotReady' ? 'writer not ready' : 'read-only (no Console writer)'}
      {' · '}Full administration: {item.fullAdministration ? 'enabled by cluster owner' : 'not enabled'}</li>)}</ul>
    {writable.length === 0 && <p className="local-users-hint" role="note">{list.clusters.length === 0
      ? 'No native cluster is configured for direct access management.'
      : 'Read-only: no cluster has a Console writer configured. Existing assignments are listed below; ask the cluster owner to run the access setup to grant or remove access here.'}</p>}
    {assigning && <form className="local-users-form local-users-assign" onSubmit={assign} aria-label="Assign cluster access">
      <label><span>User</span><select value={identity} onChange={event => setIdentity(event.target.value)} required>
        <option value="">Choose a user…</option>{identities.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label>
      <label><span>Cluster</span><select value={clusterId} onChange={event => { setClusterId(event.target.value); setSelected([]); setAll(false) }} required>
        <option value="">Choose a cluster…</option>{writable.map(item => <option key={item.clusterId} value={item.clusterId} disabled={item.writer !== 'Ready'}>
          {item.clusterName}{item.writer === 'Ready' ? '' : ' (writer not ready)'}</option>)}</select></label>
      <fieldset className="local-users-namespaces" disabled={!cluster} aria-describedby="namespaces-help"><legend>Namespaces</legend>
        <label className="local-users-choice"><input type="checkbox" checked={all} onChange={event => { setAll(event.target.checked); setSelected([]) }}/><span>{ALL}</span></label>
        {(cluster?.namespaces ?? []).map(item => <label key={item.name} className="local-users-choice">
          <input type="checkbox" checked={selected.includes(item.name)} disabled={all} onChange={() => toggle(item.name)}/>
          <span>{item.name}{level === 'Editor' && !item.editor ? ` (Viewer only: ${reasonText(item.editorReason)})` : ''}</span></label>)}
        <p id="namespaces-help" className="local-users-hint">{cluster && !cluster.namespaces.length ? 'No assignable namespace observed yet.' : 'Protected namespaces (Kubernetes and platform system namespaces) are never offered.'}</p>
      </fieldset>
      <fieldset><legend>Access level</legend>
        {(['Viewer', 'Editor'] as const).map(value => <label key={value} className="local-users-choice">
          <input type="radio" name="access-level" value={value} checked={level === value} onChange={() => setLevel(value)}/>
          <span><strong>{value}</strong> — {LEVEL_HELP[value]}</span></label>)}
        {level === 'Editor' && <p className="local-users-hint">Editor is granted only in namespaces that enforce Pod Security "restricted". With all namespaces, other namespaces get no binding and are listed as skipped.</p>}
      </fieldset>
      <div className="local-users-assign-actions"><button type="submit" className="primary-button" disabled={busy === 'assign' || editorBlocked}>{busy === 'assign' ? 'Assigning…' : 'Assign access'}</button></div>
    </form>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-note'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    {live.length === 0 ? <p className="local-users-hint">No Console-owned cluster access yet.</p>
      : groups.map(group => {
        const user = group.method === 'Local' ? users.find(item => item.id === group.identityId) : undefined
        return <section key={group.key} className="local-users-access-group" aria-label={`Access of ${group.label}`}>
          <header><h3>{group.label}</h3>
            {user && <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming({ kind: 'revoke', user })}>Revoke kubeconfigs</button>}</header>
          {group.clusters.map(({ clusterId: id, items }) => {
            const canWrite = list.clusters.find(entry => entry.clusterId === id)?.writer === 'Ready'
            return <div key={id} className="local-users-table" role="region" aria-label={`Access of ${group.label} on ${items[0].clusterName}`} tabIndex={0}><table>
              <caption>{items[0].clusterName}<small> · ServiceAccount {items[0].serviceAccount}</small></caption>
              <thead><tr><th scope="col">Namespaces</th><th scope="col">Access level</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>{items.map(item => {
                const applied = item.namespaces.filter(entry => entry.status === 'Applied')
                const other = item.namespaces.filter(entry => entry.status !== 'Applied' && !(item.scope === 'All' && entry.reason === 'protected'))
                return <tr key={item.id}>
                  <th scope="row">{item.scope === 'All' ? ALL : item.namespace}</th>
                  <td>{item.level}</td>
                  <td><span className={`status ${STATE_CLASS[item.state]}`}>{item.state === 'Applied' ? (item.scope === 'All' ? `Applied in ${applied.length}` : applied.length ? 'Applied' : 'Skipped') : item.state}</span>
                    {item.scope === 'All' && applied.length > 0 && <small>{applied.map(entry => entry.name).join(', ')}</small>}
                    {other.map(entry => <small key={entry.name}>{entry.name}: {entry.status === 'Skipped' ? `skipped — ${reasonText(entry.reason)}` : `${entry.status.toLowerCase()}${entry.reason ? ` — ${reasonText(entry.reason)}` : ''}`}</small>)}</td>
                  <td>{canWrite && <button type="button" className="secondary-button" disabled={busy !== undefined}
                    aria-label={`Remove access of ${group.label} in ${item.scope === 'All' ? 'all namespaces' : item.namespace} on ${item.clusterName}`}
                    onClick={() => setConfirming({ kind: 'remove', item })}>Remove access</button>}</td>
                </tr>
              })}</tbody>
            </table></div>
          })}
        </section>
      })}
    {revokedCount > 0 && <p className="local-users-hint">{revokedCount} removed {revokedCount === 1 ? 'assignment is' : 'assignments are'} kept for audit.</p>}
    {confirming?.kind === 'remove' && <div className="local-users-confirm" role="alertdialog" aria-labelledby="remove-assignment-title">
      <p id="remove-assignment-title">Remove {confirming.item.level} access of {nameOf(confirming.item)} in {confirming.item.scope === 'All' ? 'all namespaces' : confirming.item.namespace} on {confirming.item.clusterName}? The RoleBindings are deleted; with no access left on the cluster, the ServiceAccount and its kubeconfigs are deleted too.</p>
      <button type="button" className="secondary-button local-users-danger" disabled={busy !== undefined} onClick={() => remove(confirming.item)}>Remove access</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</button>
    </div>}
    {confirming?.kind === 'revoke' && <div className="local-users-confirm" role="alertdialog" aria-labelledby="revoke-kubeconfigs-title">
      <p id="revoke-kubeconfigs-title">Revoke all native kubeconfigs of {confirming.user.username}? Downloaded files stop working on every cluster. Their access stays as assigned, and they can download a new kubeconfig.</p>
      <button type="button" className="secondary-button local-users-danger" disabled={busy !== undefined} onClick={() => revokeKubeconfigs(confirming.user)}>Revoke kubeconfigs</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</button>
    </div>}
  </section>
}
