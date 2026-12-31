import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ClusterReadinessList } from './ClusterReadiness'
import { NativeOnboardingActions } from './NativeOnboarding'
import { ASSIGNMENT_ERRORS as ASSIGNMENT_ERROR_TEXT, LocalUsersError, type AccessAssignment, type AccessLevel, type AssignmentList, type createLocalUsersClient, type Directory, type LocalUser, type RevocationPending } from './localUsersClient'

type Client = ReturnType<typeof createLocalUsersClient>
type Identity = { key: string, method: 'Local' | 'OIDC', identityId: string, label: string }
const STATE_CLASS: Record<AccessAssignment['state'], string> = { Applied: 'status-ready', Pending: 'status-pending', Failed: 'status-failed', Revoking: 'status-pending', Revoked: 'status-unknown' }
// UAM-3a: a requested removal is reported as confirmed only when Kubernetes showed every object absent.
const PENDING_TEXT: Record<RevocationPending, string> = {
  'cluster-not-configured': 'Native Access is no longer set up on this cluster',
  'writer-not-configured': 'the cluster has no Console writer',
  'writer-not-ready': 'the cluster cannot be reached or its writer is not ready',
  'removal-unconfirmed': 'Kubernetes did not confirm every deletion yet',
}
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
// UAM-3b: the cluster-wide read of an all-namespaces record when it is not in place.
const CLUSTER_READ_TEXT: Record<string, string> = {
  'access-setup-update-required': 'Cluster-wide read needs the current access setup on this cluster: the cluster owner renews it. Until then, namespace access only.',
  'access-setup-changed': 'Cluster-wide read is off: the cluster viewer role or the writer guard on this cluster was changed outside the Console.',
  'cluster-read-unknown': 'Cluster-wide read is not in place yet: the access setup on this cluster could not be checked. The Console retries.',
  'service-account-missing': 'Cluster-wide read is off: its ServiceAccount was deleted or replaced outside the Console.',
  'removal-unconfirmed': 'Removal of the cluster-wide read is not confirmed yet.',
}
const CLUSTER_WIDE = 'Cluster-wide read: kubectl get pods -A, namespaces, nodes, PersistentVolumes and StorageClasses, protected namespaces included, without Secrets, ConfigMaps, pod logs or VirtualMachines.'

// ADR-046 amendment (final access model): a Super Admin gives a user a Kubernetes access level (Viewer or Editor) on a
// cluster, in chosen namespaces or in all namespaces except the protected ones. The Console writer creates one
// ServiceAccount per user and cluster and one RoleBinding per namespace; Kubernetes RBAC stays the authority. "Remove
// access" deletes those bindings; "Revoke kubeconfigs" only invalidates downloaded kubeconfigs and keeps the access.
export function AccessAssignments({ client, users, directory, onSessionEnded, onLoaded }: {
  client: Client, users: LocalUser[], directory?: Directory, onSessionEnded: () => void,
  /** UAM-1 M4: every loaded list (null when unavailable), so the Console access panel can show it per user, read-only. */
  onLoaded?: (list: AssignmentList | null) => void,
}) {
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const [busy, setBusy] = useState<string>()
  const [assigning, setAssigning] = useState(false)
  const [confirming, setConfirming] = useState<{ kind: 'remove', item: AccessAssignment } | { kind: 'revoke', user: LocalUser }>()
  const [list, setList] = useState<AssignmentList | null>()
  // UAM-3a: single sign-on users from subjects.json and from the user directory (signed in at least once), as the server
  // lists them; an older server sends none, and the subjects.json entries are offered as before.
  const configured = (directory?.federated ?? []).map(subject => ({ key: `OIDC:${subject.identityId}`, method: 'OIDC' as const, identityId: subject.identityId,
    label: `${subject.displayName} (${subject.providerId})` }))
  const identities: Identity[] = [
    ...users.filter(user => user.enabled).map(user => ({ key: `Local:${user.id}`, method: 'Local' as const, identityId: user.id, label: `${user.username} (Local)` })),
    ...(list?.federatedUsers ? list.federatedUsers.map(user => configured.find(item => item.identityId === user.identityId) ??
      { key: `OIDC:${user.identityId}`, method: 'OIDC' as const, identityId: user.identityId, label: `${user.displayName} (single sign-on)` }) : configured),
  ]
  const nameOf = (item: { method: string, identityId: string }) => identities.find(identity => identity.method === item.method && identity.identityId === item.identityId)?.label
    ?? users.find(user => item.method === 'Local' && user.id === item.identityId)?.username ?? `${item.method} identity ${item.identityId}`
  const [identity, setIdentity] = useState('')
  const [clusterId, setClusterId] = useState('')
  const [all, setAll] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [also, setAlso] = useState<string[]>([])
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

  // UAM-3a: every activated cluster is listed with its readiness; only Ready clusters with a ready writer take assignments.
  const isAssignable = (item: AssignmentList['clusters'][number]) => item.assignable ?? item.writer === 'Ready'
  const writable = list.clusters.filter(isAssignable)
  const cluster = list.clusters.find(item => item.clusterId === clusterId)
  const reset = () => { setIdentity(''); setClusterId(''); setAll(false); setSelected([]); setAlso([]); setLevel('Viewer') }
  const assign = async (event: FormEvent) => {
    event.preventDefault()
    const who = identities.find(item => item.key === identity)
    if (!who || !cluster || (!all && !selected.length)) return setMessage({ text: 'Choose a user, a cluster and at least one namespace.', error: true })
    setBusy('assign'); setMessage(undefined)
    const scope = all ? { allNamespaces: true as const } : { namespaces: selected }
    if (also.length) {
      // UAM-3a (D5): each named cluster is applied and reported on its own.
      try {
        const { results } = await client.assignMany({ method: who.method, identityId: who.identityId, clusterIds: [cluster.clusterId, ...also], level, ...scope })
        const nameOfCluster = (id: string) => list?.clusters.find(item => item.clusterId === id)?.clusterName ?? id
        const done = results.filter(item => item.applied).map(item => nameOfCluster(item.clusterId))
        const failed = results.filter(item => !item.applied).map(item => `${nameOfCluster(item.clusterId)} (${item.error ? (ASSIGNMENT_ERROR_TEXT[item.error] ?? item.error) : 'not applied'})`)
        setMessage({ text: [done.length ? `${who.label} now has ${level} access on ${done.join(', ')}.` : '', failed.length ? `Not granted on ${failed.join('; ')}.` : ''].filter(Boolean).join(' '),
          error: failed.length > 0 })
        if (!failed.length) { reset(); setAssigning(false) }
      } catch (failure) { fail(failure) } finally { setBusy(undefined); await load() }
      return
    }
    try {
      const { assignments, applied } = await client.assign({ method: who.method, identityId: who.identityId, clusterId: cluster.clusterId, level,
        ...(all ? { allNamespaces: true as const } : { namespaces: selected }) })
      const wide = assignments.some(item => item.clusterRead?.status === 'Applied')
      const where = all ? (wide ? 'all namespaces (cluster-wide read; access level in eligible namespaces)' : 'all namespaces except protected ones') : selected.join(', ')
      const bound = wide || assignments.some(item => item.namespaces.some(entry => entry.status === 'Applied'))
      setMessage(applied && !bound ? { text: `${who.label} got no access on ${cluster.clusterName}: no namespace qualifies. Remove the entry, or assign namespaces that qualify.`, error: true }
        : applied ? { text: `${who.label} now has ${level} access in ${where} on ${cluster.clusterName}. They download a kubeconfig from the cluster page.`, error: false }
        : { text: `Access could not be applied on ${cluster.clusterName} (${assignments.filter(item => item.state === 'Failed').map(item => item.namespace ?? ALL).join(', ') || 'ServiceAccount'}). Nothing was granted there.`, error: true })
      if (applied) { reset(); setAssigning(false) }
    } catch (failure) { fail(failure) } finally { setBusy(undefined); await load() }
  }
  // The person's other access on the cluster that keeps the same ServiceAccount (and so their kubeconfigs) after a removal:
  // exactly what the server counts (Applied, or Pending for less than 2 minutes; independent qualification N3).
  const shared = (item: AccessAssignment) => list.assignments.some(other => other.id !== item.id && other.clusterId === item.clusterId
    && other.serviceAccount === item.serviceAccount && (other.state === 'Applied'
      || (other.state === 'Pending' && Date.now() - new Date(other.createdAt).getTime() <= 120_000)))
  const remove = async (item: AccessAssignment) => {
    setBusy(item.id); setMessage(undefined)
    try {
      const { revoked, assignment, pending } = await client.revokeAssignment(item.id)
      const open = assignment.namespaces.filter(entry => entry.reason === 'removal-unconfirmed').map(entry => entry.name)
      setMessage(revoked ? { text: `Removed ${item.level} access of ${nameOf(item)} in ${item.namespace ?? 'all namespaces'} on ${item.clusterName}. Kubernetes confirmed the removal.`, error: false }
        : { text: `Removal requested, not confirmed yet: ${PENDING_TEXT[pending ?? 'removal-unconfirmed']}${open.length ? ` (${open.join(', ')})` : ''}. `
          + (shared(item) ? 'The Console no longer grants this access; the person keeps their other access on this cluster and their kubeconfigs, which keep only those rights.'
            : 'The Console no longer grants this access and its kubeconfigs are being revoked.')
          + ' The Console completes the removal in Kubernetes as soon as it can and shows Removed only then.', error: true })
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
  const others = cluster ? writable.filter(item => item.clusterId !== cluster.clusterId) : []

  return <section className="panel local-users-section" aria-labelledby="cluster-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin · {live.length} active</span><h2 id="cluster-access-title">Cluster access</h2></div>
      {writable.length > 0 && <button type="button" className="primary-button" aria-expanded={assigning} onClick={() => { setAssigning(!assigning); setMessage(undefined) }}>{assigning ? 'Cancel' : 'Assign access'}</button>}</div>
    <p>Give a Developer Viewer or Editor access in chosen namespaces of a cluster, or in all namespaces: read-only cluster-wide, and the access level in every namespace that is not protected. Kubernetes RBAC stays the authority: the kubeconfig grants exactly this access. Access defined in the declarative mapping takes precedence and is changed there.</p>
    <ClusterReadinessList clusters={list.clusters} actions={cluster => <NativeOnboardingActions key={cluster.clusterId} cluster={cluster}
      onboarding={list.onboarding} client={client} onChanged={() => { void load() }}/>}/>
    {writable.length === 0 && list.clusters.length > 0 && <p className="local-users-hint" role="note">No cluster is ready for access management yet. Existing assignments are listed below; each cluster shows its next step.</p>}
    {assigning && <form className="local-users-form local-users-assign" onSubmit={assign} aria-label="Assign cluster access">
      <label><span>User</span><select value={identity} onChange={event => setIdentity(event.target.value)} required>
        <option value="">Choose a user…</option>{identities.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label>
      <label><span>Cluster</span><select value={clusterId} onChange={event => { setClusterId(event.target.value); setSelected([]); setAll(false); setAlso([]) }} required>
        <option value="">Choose a cluster…</option>{writable.map(item => <option key={item.clusterId} value={item.clusterId}>{item.clusterName}</option>)}</select></label>
      <fieldset className="local-users-namespaces" disabled={!cluster} aria-describedby="namespaces-help"><legend>Namespaces</legend>
        <label className="local-users-choice"><input type="checkbox" checked={all} onChange={event => { setAll(event.target.checked); setSelected([]) }}/><span>{ALL}</span></label>
        {(cluster?.namespaces ?? []).map(item => <label key={item.name} className="local-users-choice">
          <input type="checkbox" checked={selected.includes(item.name)} disabled={all} onChange={() => toggle(item.name)}/>
          <span>{item.name}{level === 'Editor' && !item.editor ? ` (Viewer only: ${reasonText(item.editorReason)})` : ''}</span></label>)}
        <p id="namespaces-help" className="local-users-hint">{cluster && !cluster.namespaces.length ? 'No assignable namespace observed yet.' : 'Protected namespaces (Kubernetes and platform system namespaces) are never offered.'}</p>
        {all && cluster && <p className="local-users-hint" role="note">{cluster.clusterRead === 'Ready'
          ? `${CLUSTER_WIDE} The access level applies in every eligible namespace.`
          : cluster.clusterRead === 'UpdateRequired' ? 'This cluster\'s access setup predates cluster-wide read: all namespaces gives access in eligible namespaces only until the cluster owner renews the setup.'
            : cluster.clusterRead === 'Changed' ? 'Cluster-wide read is off on this cluster: its cluster viewer role or writer guard was changed outside the Console. All namespaces gives access in eligible namespaces only.'
              : 'All namespaces gives access in every eligible namespace, and cluster-wide read where the cluster\'s access setup provides it.'}</p>}
      </fieldset>
      {cluster && writable.length > 1 && <fieldset className="local-users-namespaces" aria-describedby="also-help"><legend>Also apply to</legend>
        {/* UAM-3b: select every cluster that is Ready now (D5: named clusters, no standing grant for clusters set up later). */}
        <label className="local-users-choice"><input type="checkbox" checked={others.length > 0 && others.every(item => also.includes(item.clusterId))}
          onChange={event => setAlso(event.target.checked ? others.map(item => item.clusterId) : [])}/><span>All ready clusters ({others.length})</span></label>
        {others.map(item => <label key={item.clusterId} className="local-users-choice">
          <input type="checkbox" checked={also.includes(item.clusterId)} onChange={() => setAlso(current => current.includes(item.clusterId)
            ? current.filter(id => id !== item.clusterId) : [...current, item.clusterId])}/><span>{item.clusterName}</span></label>)}
        <p id="also-help" className="local-users-hint">The same level and namespaces on each chosen cluster. Every cluster is named here; each is applied and reported on its own. Clusters set up later are not included.</p>
      </fieldset>}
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
            const entry = list.clusters.find(candidate => candidate.clusterId === id)
            const canWrite = entry ? isAssignable(entry) : false
            return <div key={id} className="local-users-table" role="region" aria-label={`Access of ${group.label} on ${items[0].clusterName}`} tabIndex={0}><table>
              <caption>{items[0].clusterName}<small> · ServiceAccount {items[0].serviceAccount}</small></caption>
              <thead><tr><th scope="col">Namespaces</th><th scope="col">Access level</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>{items.map(item => {
                const applied = item.namespaces.filter(entry => entry.status === 'Applied')
                const other = item.namespaces.filter(entry => entry.status !== 'Applied' && !(item.scope === 'All' && entry.reason === 'protected'))
                const protectedSkips = item.scope === 'All' ? item.namespaces.filter(entry => entry.reason === 'protected').length : 0
                // OK-294: an Applied all-namespaces record that binds nothing grants no access; say so instead of green.
                // UAM-3b: the cluster-wide read counts as access.
                const wide = item.scope === 'All' && item.clusterRead?.status === 'Applied'
                const empty = item.state === 'Applied' && item.scope === 'All' && applied.length === 0 && !wide
                const clusterNote = item.scope === 'All' && item.state === 'Applied' && item.clusterRead && item.clusterRead.status !== 'Applied'
                  ? (item.clusterRead.reason ? CLUSTER_READ_TEXT[item.clusterRead.reason] ?? item.clusterRead.reason : 'Cluster-wide read is not applied yet; the Console retries.') : undefined
                return <tr key={item.id}>
                  <th scope="row">{item.scope === 'All' ? ALL : item.namespace}</th>
                  <td>{item.level}</td>
                  <td><span className={`status ${empty ? 'status-pending' : STATE_CLASS[item.state]}`}>{empty ? 'No namespace qualifies' : item.state === 'Applied' ? (item.scope === 'All' ? (wide ? `Cluster-wide read · ${item.level} in ${applied.length}` : `Applied in ${applied.length}`) : applied.length ? 'Applied' : 'Skipped')
                    : item.state === 'Revoking' ? 'Removal requested' : item.state}</span>
                    {item.state === 'Revoking' && <small>Requested {item.revocationRequestedAt ? new Date(item.revocationRequestedAt).toLocaleString() : ''}; not confirmed by Kubernetes yet. The Console no longer grants it. {shared(item)
                      ? <>To cut it at once, the cluster owner can delete its RoleBinding {item.scope === 'All' ? 'in each namespace and its ClusterRoleBinding' : `in namespace ${item.namespace}`} (deleting ServiceAccount {item.serviceAccount} would also end the person's other access on this cluster).</>
                      : <>To cut access at once, the cluster owner can delete ServiceAccount {item.serviceAccount} in namespace openkubes-access.</>}</small>}
                    {item.scope === 'All' && applied.length > 0 && <small>{applied.map(entry => entry.name).join(', ')}</small>}
                    {empty && <small>This access grants nothing and no kubeconfig can be issued for it. Remove it, or assign namespaces that qualify.</small>}
                    {wide && <small>{CLUSTER_WIDE}</small>}
                    {clusterNote && <small>{clusterNote}</small>}
                    {protectedSkips > 0 && <small>{protectedSkips} protected {protectedSkips === 1 ? 'namespace' : 'namespaces'} skipped</small>}
                    {other.map(entry => <small key={entry.name}>{entry.name}: {entry.status === 'Skipped' ? `skipped — ${reasonText(entry.reason)}` : `${entry.status.toLowerCase()}${entry.reason ? ` — ${reasonText(entry.reason)}` : ''}`}</small>)}</td>
                  <td>{canWrite && <button type="button" className="secondary-button" disabled={busy !== undefined}
                    aria-label={`Remove access of ${group.label} in ${item.scope === 'All' ? 'all namespaces' : item.namespace} on ${item.clusterName}`}
                    onClick={() => setConfirming({ kind: 'remove', item })}>{item.state === 'Revoking' ? 'Retry removal' : 'Remove access'}</button>}</td>
                </tr>
              })}</tbody>
            </table></div>
          })}
        </section>
      })}
    {revokedCount > 0 && <p className="local-users-hint">{revokedCount} removed {revokedCount === 1 ? 'assignment is' : 'assignments are'} kept for audit.</p>}
    {confirming?.kind === 'remove' && <div className="local-users-confirm" role="alertdialog" aria-labelledby="remove-assignment-title">
      <p id="remove-assignment-title">Remove {confirming.item.level} access of {nameOf(confirming.item)} in {confirming.item.scope === 'All' ? 'all namespaces' : confirming.item.namespace} on {confirming.item.clusterName}? The RoleBindings{confirming.item.scope === 'All' ? ' and the cluster-wide read' : ''} are deleted; with no access left on the cluster, the ServiceAccount and its kubeconfigs are deleted too.</p>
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
