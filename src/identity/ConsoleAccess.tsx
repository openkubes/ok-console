import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { loadActivatedClusters, NAMESPACE, parseNamespaces, type ConsoleAccessCluster } from './consoleAccessClusters'
import { ALL_CLUSTERS, LocalUsersError, type AccessAssignment, type AssignmentList, type ConsoleAccessGrant, type ConsoleAccessUser, type ConsoleAccessView, type createLocalUsersClient, type MoveBlocker } from './localUsersClient'

type Client = ReturnType<typeof createLocalUsersClient>

// Keep the full opaque key visible even when the IdP supplies neither name nor email.
const userLabel = (user: ConsoleAccessUser) => user.source === 'Local' ? `${user.displayName} (Local)`
  : `${user.key} · ${user.emailVerified && user.email ? `Verified email ${user.email} · ` : ''}${user.displayName} (Single sign-on)`
const scopeText = (grant: Pick<ConsoleAccessGrant, 'namespaceScope' | 'namespaces'>) => grant.namespaceScope === 'All'
  ? 'All namespaces, including cluster resources' : grant.namespaces.join(', ')

// UAM-1 (ADR-Platform-052), the primary use case: a Super Admin selects a Local or single sign-on user, one or more
// clusters (or All clusters, including clusters registered later), all or selected namespaces, and the Viewer role. The grant decides what the user sees in the Console and applies
// on their next request. It never creates a kubeconfig: Kubernetes access stays managed separately (Cluster access).
const defaultLoadClusters = () => loadActivatedClusters()
// UAM-1 M4: Cluster access (Native Kubernetes Access) is the same Console identity: a Local account ID or a configured
// single sign-on identity. Shown here read-only beside Console access; it is managed only under Cluster access.
const nativeOf = (user: Pick<ConsoleAccessUser, 'nativeIdentity'>, list: AssignmentList | null | undefined) => (list?.assignments ?? [])
  .filter(item => item.state !== 'Revoked' && item.method === user.nativeIdentity?.method && item.identityId === user.nativeIdentity.identityId)
// UAM-1 M6: why a subjects.json entry stays there (ADR-052 §10: a move never changes effective access).
const blockerText = (blocker: MoveBlocker) => blocker.code === 'MORE_THAN_CONSOLE_ACCESS'
  ? `it also grants ${blocker.permissions.join(', ')}, which Console access never gives`
  : { LESS_THAN_CONSOLE_ACCESS: 'it grants less than Console access does', OTHER_TENANTS: 'it lists other tenants',
    NATIVE_ACCESS: 'Cluster access (kubeconfig) is tied to this entry', NO_CONSOLE_ACCESS: 'assign Console access first',
    PAUSED: 'Console access is paused' }[blocker.code]
const sourceText = (user: ConsoleAccessUser) => user.origins.includes('configuration')
  ? (user.origins.includes('signed-in') ? 'subjects.json, signed in' : 'subjects.json') : 'Signed in'
const nativeText = (item: AccessAssignment) => `${item.level} in ${item.namespace ?? 'all namespaces except protected ones'} on ${item.clusterName}${item.state === 'Applied' ? '' : ` (${item.state})`}`

export function ConsoleAccess({ client, onSessionEnded, loadClusters = defaultLoadClusters, native }: {
  client: Client, onSessionEnded: () => void, loadClusters?: () => Promise<ConsoleAccessCluster[]>,
  /** The Cluster access list as the Cluster access panel loaded it; null or absent hides the read-only summary. */
  native?: AssignmentList | null,
}) {
  const [view, setView] = useState<ConsoleAccessView | null>()
  const [clusters, setClusters] = useState<ConsoleAccessCluster[]>([])
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const [busy, setBusy] = useState<string>()
  const [assigning, setAssigning] = useState(false)
  const [confirming, setConfirming] = useState<ConsoleAccessGrant>()
  const [resuming, setResuming] = useState(false)
  const [moving, setMoving] = useState<ConsoleAccessUser>()
  const [user, setUser] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [everyCluster, setEveryCluster] = useState(false)
  const [allNamespaces, setAllNamespaces] = useState(true)
  const [namespaceText, setNamespaceText] = useState('')

  const fail = useCallback((failure: unknown) => {
    if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
    setMessage({ text: failure instanceof Error ? failure.message : 'Console access is unavailable.', error: true })
  }, [onSessionEnded])
  const load = useCallback(async () => {
    let loaded: ConsoleAccessView | undefined
    try { loaded = await client.consoleAccess(); setView(loaded ?? null) } catch (failure) { setView(null); fail(failure) }
    if (loaded) try { setClusters(await loadClusters()) } catch { setClusters([]) }
  }, [client, fail, loadClusters])
  useEffect(() => { void load() }, [load])

  if (view === undefined || (view === null && !message)) return null
  if (view === null) return <section className="panel local-users-section" aria-labelledby="console-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin</span><h2 id="console-access-title">Console access</h2></div></div>
    <p className="local-users-error" role="alert">{message?.text}</p></section>

  const clusterName = (id: string) => id === ALL_CLUSTERS ? 'All clusters' : clusters.find(item => item.id === id)?.name ?? id
  const users = view.users.filter(item => item.enabled)
  const selectedUser = users.find(item => item.key === user)
  const grantLabel = (grant: ConsoleAccessGrant) => {
    const target = view.users.find(item => item.key === grant.user)
    return target ? userLabel(target) : `${grant.user ?? grant.displayName} (grant ${grant.id})`
  }
  const active = view.grants.filter(item => item.state === 'Active')
  const removed = view.grants.length - active.length
  // A configuration-mapped user already has access through the mapping, so is never waiting.
  const waiting = users.filter(item => item.source === 'Federated' && item.origins.includes('signed-in') && !item.origins.includes('configuration') &&
    !active.some(grant => grant.user === item.key))
  const federated = users.filter(item => item.source === 'Federated' && (item.origins.includes('configuration') || item.lastSignInAt))
  const accessText = (item: ConsoleAccessUser) => {
    const mine = active.filter(grant => grant.user === item.key)
    return mine.some(grant => grant.clusterId === ALL_CLUSTERS) ? 'All clusters' : mine.length ? `${mine.length} ${mine.length === 1 ? 'cluster' : 'clusters'}` : 'None'
  }
  const order = (grant: ConsoleAccessGrant) => grant.clusterId === ALL_CLUSTERS ? '' : clusterName(grant.clusterId)
  const groups = [...new Map(active.map(grant => [grant.user ?? grant.id, grant])).values()].map(first => ({
    key: first.user ?? first.id, label: grantLabel(first), user: users.find(item => item.key === first.user),
    grants: active.filter(grant => (grant.user ?? grant.id) === (first.user ?? first.id)).sort((a, b) => order(a).localeCompare(order(b))),
  }))
  // A user who sees all clusters, or holds Cluster access, keeps a group (and the switch) without a Console grant.
  for (const item of users) if ((item.seeAllClusters || nativeOf(item, native).length > 0) && !groups.some(group => group.key === item.key)) {
    groups.push({ key: item.key, label: userLabel(item), user: item, grants: [] })
  }
  const reset = () => { setUser(''); setSelected([]); setEveryCluster(false); setAllNamespaces(true); setNamespaceText('') }
  const toggle = (id: string) => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id].sort())
  const namespaces = parseNamespaces(namespaceText)
  const invalidNamespaces = namespaces.filter(name => !NAMESPACE.test(name))

  const assign = async (event: FormEvent) => {
    event.preventDefault()
    const who = selectedUser
    if (!who || (!everyCluster && !selected.length)) return setMessage({ text: 'Choose a user and at least one cluster, or all clusters.', error: true })
    if (!allNamespaces && (!namespaces.length || invalidNamespaces.length || namespaces.length > 50)) {
      return setMessage({ text: 'Enter between one and 50 valid namespace names, or choose all namespaces.', error: true })
    }
    setBusy('assign'); setMessage(undefined)
    try {
      const scope = { namespaceScope: allNamespaces ? 'All' as const : 'Selected' as const, namespaces: allNamespaces ? [] : namespaces, level: 'Viewer' as const }
      setView(await client.grantConsoleAccess(everyCluster ? { user: who.key, allClusters: true, ...scope } : { user: who.key, clusterIds: selected, ...scope }))
      const where = allNamespaces ? 'all namespaces' : namespaces.join(', ')
      const on = everyCluster ? 'all clusters, including clusters registered later,' : selected.map(clusterName).join(', ')
      setMessage({ text: `${who.source === 'Local' ? who.displayName : userLabel(who)} can now see ${where} on ${on} as Viewer. It applies on their next page load; no restart is needed.`, error: false })
      reset(); setAssigning(false)
    } catch (failure) { fail(failure) } finally { setBusy(undefined) }
  }
  const resume = async () => {
    setBusy('resume'); setMessage(undefined)
    try {
      setView(await client.resumeConsoleAccess())
      setMessage({ text: 'Console access is active again on this database. The listed grants apply on each user\'s next request.', error: false })
    } catch (failure) { fail(failure); await load() } finally { setBusy(undefined); setResuming(false) }
  }
  const seeAll = async (target: ConsoleAccessUser, enabled: boolean) => {
    setBusy(`see-all:${target.key}`); setMessage(undefined)
    try {
      setView(await client.setSeeAllClusters(target.key, enabled))
      setMessage({ text: enabled ? `${userLabel(target)} now also sees the status of every other cluster. It gives no access to their resources.`
        : `${userLabel(target)} no longer sees the status of clusters without access.`, error: false })
    } catch (failure) { fail(failure); await load() } finally { setBusy(undefined) }
  }
  const move = async (target: ConsoleAccessUser) => {
    setBusy(`move:${target.key}`); setMessage(undefined)
    try {
      setView(await client.moveToConsole(target.key))
      setMessage({ text: `${userLabel(target)} is now managed in the Console. Remove their entry from subjects.json with your next configuration change; until then it still applies. Their access stays the same.`, error: false })
    } catch (failure) { fail(failure); await load() } finally { setBusy(undefined); setMoving(undefined) }
  }
  const revoke = async (grant: ConsoleAccessGrant) => {
    setBusy(grant.id); setMessage(undefined)
    try {
      setView(await client.revokeConsoleAccess(grant.id))
      setMessage({ text: `Removed Console access of ${grantLabel(grant)} on ${clusterName(grant.clusterId)}. It applies on their next request.`, error: false })
    } catch (failure) { fail(failure); await load() } finally { setBusy(undefined); setConfirming(undefined) }
  }

  return <section className="panel local-users-section" aria-labelledby="console-access-title">
    <div className="panel-title"><div><span className="eyebrow">Super Admin · {active.length} active</span><h2 id="console-access-title">Console access</h2></div>
      <button type="button" className="primary-button" aria-expanded={assigning} onClick={() => { setAssigning(!assigning); setMessage(undefined) }}>{assigning ? 'Cancel' : 'Assign Console access'}</button></div>
    <p>Choose what a user can see in the Console: a Local or single sign-on user, one or more clusters or all clusters, all or selected namespaces, and the Viewer role. It applies on the user's next request, without a restart. It does not create a kubeconfig: kubectl access is managed separately under Cluster access.</p>
    {view.paused && <div className="local-users-confirm" role="alert" aria-labelledby="console-access-paused-title">
      <p id="console-access-paused-title"><strong>Console access is paused.</strong> This database is not the one the grants were
        recorded in{view.paused.recordedAt ? ` on ${new Date(view.paused.recordedAt).toLocaleString()}` : ''}: it was restored from a backup,
        recovered to an earlier point, failed over or moved. Grants removed after that backup was taken may be listed as active again.
        Until you resume, no grant gives anyone access.</p>
      <p>Review the list below and remove every grant that should not be active, then resume.</p>
      {!resuming ? <button type="button" className="primary-button" disabled={busy !== undefined} onClick={() => setResuming(true)}>Review complete — resume Console access</button>
        : <><p>Resume Console access with the {active.length} active {active.length === 1 ? 'grant' : 'grants'} listed below?</p>
          <button type="button" className="primary-button" disabled={busy !== undefined} onClick={resume}>Resume</button>
          <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setResuming(false)}>Cancel</button></>}
    </div>}
    {waiting.length > 0 && <p className="local-users-hint" role="note">Signed in, waiting for access: {waiting.map(userLabel).join(', ')}.</p>}
    {assigning && <form className="local-users-form local-users-assign local-users-console-assign" onSubmit={assign} aria-label="Assign Console access">
      <label><span>User</span><select value={user} onChange={event => setUser(event.target.value)} required>
        <option value="">Choose a user…</option>{users.map(item => <option key={item.key} value={item.key}>{userLabel(item)}</option>)}</select>
        {selectedUser?.source === 'Federated' && <small>{userLabel(selectedUser)}</small>}</label>
      <fieldset className="local-users-namespaces" aria-describedby="console-clusters-help"><legend>Clusters</legend>
        <label className="local-users-choice"><input type="radio" name="console-clusters" checked={!everyCluster} onChange={() => setEveryCluster(false)}/>
          <span><strong>Selected clusters</strong></span></label>
        {!everyCluster && clusters.map(item => <label key={item.id} className="local-users-choice">
          <input type="checkbox" checked={selected.includes(item.id)} onChange={() => toggle(item.id)}/><span>{item.name}</span></label>)}
        <label className="local-users-choice"><input type="radio" name="console-clusters" checked={everyCluster} onChange={() => setEveryCluster(true)}/>
          <span><strong>All clusters</strong> — every activated cluster, including clusters registered later</span></label>
        <p id="console-clusters-help" className="local-users-hint">{clusters.length ? 'Every activated cluster can be assigned: Local, Pull and Outbound. No access setup is needed.' : 'No activated cluster is visible yet.'}</p>
      </fieldset>
      <fieldset className="local-users-namespaces"><legend>Namespaces</legend>
        <label className="local-users-choice"><input type="radio" name="console-namespaces" checked={allNamespaces} onChange={() => setAllNamespaces(true)}/>
          <span><strong>All namespaces</strong> — every namespace and the cluster resources (Nodes, storage)</span></label>
        <label className="local-users-choice"><input type="radio" name="console-namespaces" checked={!allNamespaces} onChange={() => setAllNamespaces(false)}/>
          <span><strong>Selected namespaces</strong></span></label>
        {!allNamespaces && <label><span>Namespace names, separated by commas</span>
          <input value={namespaceText} onChange={event => setNamespaceText(event.target.value)} placeholder="team-a, team-b" aria-invalid={invalidNamespaces.length > 0}/></label>}
        {!allNamespaces && invalidNamespaces.length > 0 && <p className="local-users-error" role="alert">Not a valid namespace name: {invalidNamespaces.join(', ')}</p>}
      </fieldset>
      <fieldset><legend>Role</legend>
        <label className="local-users-choice"><input type="radio" name="console-level" checked readOnly/>
          <span><strong>Viewer</strong> — see resources, status and events in the Console. No changes. Secrets and ConfigMaps are never shown.</span></label>
      </fieldset>
      <div className="local-users-assign-actions"><button type="submit" className="primary-button" disabled={busy === 'assign'}>{busy === 'assign' ? 'Assigning…' : 'Assign Console access'}</button></div>
    </form>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-note'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    {groups.length === 0 ? <p className="local-users-hint">No Console access assigned yet.</p>
      : groups.map(group => <div key={group.key} className="local-users-table" role="region" aria-label={`Console access of ${group.label}`} tabIndex={0}>
        {group.user && <label className="local-users-choice"><input type="checkbox" checked={group.user.seeAllClusters === true} disabled={busy !== undefined}
          onChange={event => seeAll(group.user!, event.target.checked)}/>
          <span><strong>See all clusters</strong> — also list the status of the clusters this user has no access to. No access to their resources.</span></label>}
        {group.grants.length === 0 ? <p className="local-users-hint">{group.label}: no Console access assigned. They see no resources in the Console.</p> : <table>
        <caption>{group.label}</caption>
        <thead><tr><th scope="col">Cluster</th><th scope="col">Namespaces</th><th scope="col">Role</th><th scope="col">Since</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{group.grants.map(grant => <tr key={grant.id}>
          <th scope="row">{clusterName(grant.clusterId)}</th><td>{scopeText(grant)}</td><td>{grant.level}</td>
          <td><time dateTime={grant.createdAt}>{new Date(grant.createdAt).toLocaleString()}</time></td>
          <td><button type="button" className="secondary-button" disabled={busy !== undefined} aria-label={`Remove Console access of ${grantLabel(grant)} on ${clusterName(grant.clusterId)}`}
            onClick={() => setConfirming(grant)}>Remove</button></td>
        </tr>)}</tbody>
      </table>}
        {native && group.user && (() => {
          const kubeconfig = nativeOf(group.user, native)
          return <p className="local-users-hint">Cluster access (kubeconfig), managed separately under Cluster access: {kubeconfig.length ? kubeconfig.map(nativeText).join('; ') : 'none'}.</p>
        })()}</div>)}
    {removed > 0 && <p className="local-users-hint">{removed} removed {removed === 1 ? 'grant is' : 'grants are'} kept for audit.</p>}
    {federated.length > 0 && <div className="local-users-table" role="region" aria-label="Single sign-on users" tabIndex={0}><table>
      <caption>Single sign-on users</caption>
      <thead><tr><th scope="col">User</th><th scope="col">Source</th><th scope="col">Last sign-in</th><th scope="col">Console access</th><th scope="col">subjects.json</th></tr></thead>
      <tbody>{federated.map(item => <tr key={item.key}>
        <th scope="row">{userLabel(item)}</th>
        <td>{sourceText(item)}</td>
        <td>{item.lastSignInAt ? <time dateTime={item.lastSignInAt}>{new Date(item.lastSignInAt).toLocaleString()}</time> : 'Not yet'}</td>
        <td>{accessText(item)}</td>
        <td>{!item.configuration ? 'Not listed'
          : item.configuration.movedAt ? <>Managed in the Console since <time dateTime={item.configuration.movedAt}>{new Date(item.configuration.movedAt).toLocaleDateString()}</time>. Remove the entry from subjects.json; until then it still applies.</>
            : item.configuration.blockers.length === 0 ? <button type="button" className="secondary-button" disabled={busy !== undefined}
              aria-label={`Move ${userLabel(item)} to Console management`} onClick={() => setMoving(item)}>Move to Console management</button>
              : `Stays: ${item.configuration.blockers.map(blockerText).join('; ')}.`}</td>
      </tr>)}</tbody>
    </table></div>}
    {moving && <div className="local-users-confirm" role="alertdialog" aria-labelledby="move-to-console-title">
      <p id="move-to-console-title">Move {userLabel(moving)} to Console management? Their Console access already matches their subjects.json entry{moving.configuration?.seesAllClusters ? ', and See all clusters is switched on for them' : ''}, so nothing changes for them. Afterwards remove the entry from subjects.json.</p>
      <button type="button" className="primary-button" disabled={busy !== undefined} onClick={() => move(moving)}>Move</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setMoving(undefined)}>Cancel</button>
    </div>}
    {confirming && <div className="local-users-confirm" role="alertdialog" aria-labelledby="remove-console-access-title">
      <p id="remove-console-access-title">Remove Console access of {grantLabel(confirming)} on {clusterName(confirming.clusterId)} ({scopeText(confirming)})? It applies on their next request. Kubeconfig access, if any, is not changed.</p>
      <button type="button" className="secondary-button local-users-danger" disabled={busy !== undefined} onClick={() => revoke(confirming)}>Remove</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</button>
    </div>}
  </section>
}
