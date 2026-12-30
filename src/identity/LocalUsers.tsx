import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { createLocalUsersClient, LocalUsersError, type AssignmentList, type CredentialPolicy, type Directory, type IssuedReset, type KubeconfigCredential, type KubernetesAccount, type LocalUser, type Role } from './localUsersClient'
import { AccessAssignments } from './AccessAssignments'
import { ConsoleAccess } from './ConsoleAccess'
import { CredentialList } from '../kubeconfig/CredentialList'
import { credentialName } from '../kubeconfig/credentialName'
import { DataTable } from '../ui/DataTable'
import { Drawer } from '../ui/Drawer'
import { StateMessage } from '../ui/StateMessage'
import { Tabs } from '../ui/Tabs'
import './localUsers.css'

type Client = ReturnType<typeof createLocalUsersClient>
const roleOf = (user: LocalUser): Role => user.superAdmin ? 'Super Admin' : user.administrator ? 'Administrator' : 'Reader'
const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/
const formatTime = (value?: string) => value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'

function ResetCodeNotice({ issued, onDone }: { issued: IssuedReset & { reason: string }, onDone: () => void }) {
  // The username in the link only pre-fills the form; the activation code is never put in a URL.
  const link = `${window.location.origin}${window.location.pathname}#/set-password/${encodeURIComponent(issued.user.username)}`
  const [copied, setCopied] = useState<'code' | 'link'>()
  const copy = async (what: 'code' | 'link') => {
    try { await navigator.clipboard.writeText(what === 'code' ? issued.resetCode : link); setCopied(what) } catch { setCopied(undefined) }
  }
  return <section className="panel local-users-code" role="alertdialog" aria-labelledby="reset-code-title" aria-describedby="reset-code-help">
    <span className="eyebrow">{issued.reason}</span>
    <h2 id="reset-code-title">Activation code for {issued.user.username}</h2>
    <p id="reset-code-help"><strong>This is not a password and cannot be used to sign in.</strong> {issued.user.username} uses it once on the password setup page to choose their own password. It expires at {formatTime(issued.resetExpiresAt)} and is shown only now.</p>
    <div className="local-users-code-value"><code aria-label="Activation code">{issued.resetCode}</code><button type="button" className="secondary-button" onClick={() => copy('code')}>{copied === 'code' ? 'Copied' : 'Copy code'}</button></div>
    <p>Password setup page: <a href={link}>{link}</a> <button type="button" className="secondary-button" onClick={() => copy('link')}>{copied === 'link' ? 'Copied' : 'Copy link'}</button></p>
    <p>Share the link and the code with {issued.user.username} through a trusted channel.</p>
    <button type="button" className="primary-button" onClick={onDone}>Done</button>
  </section>
}

// OK-261: installation-wide lifetime of newly downloaded kubeconfig credentials. Only a Super Admin can change it.
function CredentialLifetime({ client, editable, onSessionEnded }: { client: Client, editable: boolean, onSessionEnded: () => void }) {
  const [policy, setPolicy] = useState<CredentialPolicy>()
  const [never, setNever] = useState(false)
  const [days, setDays] = useState('30')
  const [cap, setCap] = useState('5')
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const [busy, setBusy] = useState(false)
  const apply = (value: CredentialPolicy) => {
    setPolicy(value); setNever(value.lifetimeDays === null)
    if (value.lifetimeDays !== null) setDays(String(value.lifetimeDays))
    if (value.maxActiveCredentials !== undefined) setCap(String(value.maxActiveCredentials))
  }
  useEffect(() => { client.policy().then(apply).catch(() => setMessage({ text: 'The credential policy is unavailable.', error: true })) }, [client])
  const save = async (event: FormEvent) => {
    event.preventDefault()
    const value = never ? null : Number(days)
    if (value !== null && !(Number.isInteger(value) && value >= 1 && value <= 3650)) return setMessage({ text: 'Enter a whole number of days between 1 and 3650.', error: true })
    const limit = policy?.maxActiveCredentials === undefined ? undefined : Number(cap)
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 20)) return setMessage({ text: 'Enter a limit between 1 and 20 kubeconfigs.', error: true })
    setBusy(true); setMessage(undefined)
    try {
      apply(await (limit === undefined ? client.setPolicy(value) : client.setPolicy(value, limit)))
      setMessage({ text: value === null ? 'New kubeconfigs will not expire. Existing ones keep their expiry.' : `New kubeconfigs will expire after ${value} days. Existing ones keep their expiry.`, error: false })
    } catch (failure) {
      if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
      setMessage({ text: failure instanceof Error ? failure.message : 'The policy could not be saved.', error: true })
    } finally { setBusy(false) }
  }
  const current = policy === undefined ? 'Loading…' : `${policy.lifetimeDays === null ? 'Never expires' : `${policy.lifetimeDays} days`}${
    policy.maxActiveCredentials === undefined ? '' : `, at most ${policy.maxActiveCredentials} active per user and cluster`}`
  return <section className="panel local-users-section" aria-labelledby="credential-lifetime-title">
    <div className="panel-title"><div><span className="eyebrow">Installation policy</span><h2 id="credential-lifetime-title">Local Gateway kubeconfig lifetime</h2></div></div>
    <p>Current: <strong>{current}</strong>. Applies to Local Gateway kubeconfigs downloaded from now on. Existing credentials keep their expiry, and every credential can still be revoked; disabling an account or removing access also ends it.</p>
    <p>Native Kubernetes kubeconfigs have their own lifetime, set per cluster by the cluster owner (the cluster page shows it, for example "valid for 1 h"). The active-kubeconfig limit applies to both.</p>
    {editable ? <form className="local-users-form local-users-policy" onSubmit={save}>
      <fieldset><legend className="sr-only">Lifetime</legend>
        <label className="local-users-choice"><input type="radio" name="lifetime" checked={!never} onChange={() => setNever(false)}/><span>Expires after</span>
          <input type="number" aria-label="Lifetime in days" min={1} max={3650} step={1} value={days} disabled={never} onChange={(event) => setDays(event.target.value)}/><span>days</span></label>
        <label className="local-users-choice"><input type="radio" name="lifetime" checked={never} onChange={() => setNever(true)}/><span>Never expires</span></label>
      </fieldset>
      {never && <p className="local-users-warning">Non-expiring credentials stay valid until they are revoked, the account is disabled or access is removed.</p>}
      {policy?.maxActiveCredentials !== undefined && <label className="local-users-choice"><span>At most</span>
        <input type="number" aria-label="Active kubeconfigs per user and cluster" min={1} max={20} step={1} value={cap} onChange={(event) => setCap(event.target.value)}/>
        <span>active kubeconfigs per user and cluster. A lower limit revokes nothing; users revoke one before downloading another.</span></label>}
      <div><button type="submit" className="primary-button" disabled={busy || policy === undefined}>{busy ? 'Saving…' : 'Save policy'}</button></div>
    </form> : <p>Only a Super Admin can change this policy.</p>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-note'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </section>
}

// OK-214 S1: an Administrator inspects a user's kubeconfig credentials (metadata only) and revokes them individually.
function UserCredentials({ client, user, onSessionEnded }: { client: Client, user: LocalUser, onSessionEnded: () => void }) {
  const [credentials, setCredentials] = useState<KubeconfigCredential[]>()
  const [confirming, setConfirming] = useState<KubeconfigCredential>()
  const [busy, setBusy] = useState<string>()
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const fail = useCallback((failure: unknown) => {
    if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
    setMessage({ text: failure instanceof LocalUsersError && failure.status === 404 ? 'That credential is no longer active.'
      : failure instanceof Error ? failure.message : 'The credentials are unavailable.', error: true })
  }, [onSessionEnded])
  useEffect(() => {
    setCredentials(undefined); setMessage(undefined); setConfirming(undefined)
    client.credentials(user.id).then(result => setCredentials(result.credentials)).catch(fail)
  }, [client, user.id, fail])
  const revoke = async (credential: KubeconfigCredential) => {
    setBusy(credential.grantId); setMessage(undefined)
    try {
      setCredentials((await client.revokeCredential(user.id, credential.grantId)).credentials)
      setMessage({ text: `Revoked ${credentialName(credential)} of ${user.username}. Their other credentials still work.`, error: false })
    } catch (failure) {
      fail(failure)
      client.credentials(user.id).then(result => setCredentials(result.credentials)).catch(() => {})
    } finally { setBusy(undefined); setConfirming(undefined) }
  }
  return <section className="local-users-drawer-section" aria-label={`Kubeconfig credentials of ${user.username}`}>
    <p>Kubeconfig credentials {user.username} obtained on the cluster page. Tokens are never shown. Revoking one credential leaves the others valid; disable the account to end all of them.</p>
    {credentials === undefined && !message && <p role="status">Loading credentials…</p>}
    {credentials && <CredentialList credentials={credentials} owner={user.username} busy={busy} onRevoke={setConfirming}/>}
    {confirming && <div className="local-users-confirm" role="alertdialog" aria-labelledby="revoke-credential-title">
      <p id="revoke-credential-title">Revoke {credentialName(confirming)} of {user.username}? Kubeconfig files using it stop working at their next request.</p>
      <button type="button" className="secondary-button local-users-danger" disabled={busy !== undefined} onClick={() => revoke(confirming)}>Revoke credential</button>
      <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</button>
    </div>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-note'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </section>
}

function ChangePassword({ client, onSessionEnded }: { client: Client, onSessionEnded: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(undefined)
    if (next.length < 15) return setError('Use a new password of at least 15 characters.')
    if (next !== confirm) return setError('The new passwords do not match.')
    setBusy(true)
    try {
      await client.changePassword(current, next)
      setCurrent(''); setNext(''); setConfirm('')
      onSessionEnded()
    } catch (failure) {
      setError(failure instanceof LocalUsersError && failure.status === 401 ? 'The current password is not correct.' : failure instanceof Error ? failure.message : 'The password could not be changed.')
    } finally { setBusy(false) }
  }
  return <section className="panel local-users-section" aria-labelledby="my-account-title">
    <div className="panel-title"><div><span className="eyebrow">My account</span><h2 id="my-account-title">Change password</h2></div></div>
    <p>Changing your password signs you out everywhere, including this browser.</p>
    <form className="local-users-form" onSubmit={submit}>
      <label><span>Current password</span><input type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} maxLength={256} required/></label>
      <label><span>New password (15+ characters)</span><input type="password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} minLength={15} maxLength={256} required/></label>
      <label><span>Confirm new password</span><input type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} maxLength={256} required/></label>
      {error && <p className="local-users-error" role="alert">{error}</p>}
      <div><button type="submit" className="primary-button" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button></div>
    </form>
  </section>
}

// Read-only cluster account mappings (D3): which Kubernetes ServiceAccount a user maps to on which cluster.
function KubernetesAccounts({ accounts }: { accounts: KubernetesAccount[] }) {
  if (!accounts.length) return <p className="local-users-hint">No Kubernetes account is mapped on any cluster. Native kubeconfigs show Not provisioned.</p>
  return <ul className="local-users-mappings">{accounts.map(account => <li key={`${account.clusterId}/${account.serviceAccount}`}>
    <strong>{account.clusterName}</strong><span>ServiceAccount <code>{account.serviceAccount}</code>{account.namespace ? <> in <code>{account.namespace}</code></> : null}</span></li>)}</ul>
}

type Filter = 'All' | 'Enabled' | 'Disabled' | 'Administrators'
const FILTERS: readonly Filter[] = ['All', 'Enabled', 'Disabled', 'Administrators']
const matches = (user: LocalUser, filter: Filter) => filter === 'All' || (filter === 'Enabled' ? user.enabled
  : filter === 'Disabled' ? !user.enabled : user.administrator || user.superAdmin === true)
const DRAWER_TABS = ['Account', 'Kubeconfigs'] as const
type DrawerTab = typeof DRAWER_TABS[number]

export default function LocalUsers({ currentUsername, onSessionEnded, client: provided }: { currentUsername: string, onSessionEnded: () => void, client?: Client }) {
  const client = useMemo(() => provided ?? createLocalUsersClient(), [provided])
  const [users, setUsers] = useState<LocalUser[]>()
  const [access, setAccess] = useState<'loading' | 'admin' | 'denied' | 'unavailable'>('loading')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState<string>()
  const [issued, setIssued] = useState<IssuedReset & { reason: string }>()
  const [confirmingDisable, setConfirmingDisable] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [username, setUsername] = useState('')
  const [role, setRole] = useState<Role>('Reader')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('All')
  const [selectedId, setSelectedId] = useState<string>()
  const [native, setNative] = useState<AssignmentList | null>(null)
  const [tab, setTab] = useState<DrawerTab>('Account')
  const [directory, setDirectory] = useState<Directory>()

  const load = useCallback(async () => {
    try {
      setUsers(await client.list())
      setAccess('admin')
      // The directory is optional: without it the page still manages Local accounts.
      setDirectory(await client.directory().catch(() => undefined))
    } catch (failure) {
      if (failure instanceof LocalUsersError && failure.status === 401) return onSessionEnded()
      setAccess(failure instanceof LocalUsersError && failure.status === 403 ? 'denied' : 'unavailable')
    }
  }, [client, onSessionEnded])
  useEffect(() => { void load() }, [load])

  const run = async (key: string, action: () => Promise<{ user: LocalUser } | IssuedReset>, success: (user: LocalUser) => string, reason?: string) => {
    setBusy(key); setError(undefined); setNotice('')
    try {
      const result = await action()
      if ('resetCode' in result && reason) setIssued({ ...result, reason })
      setNotice(success(result.user))
      await load()
      return true
    } catch (failure) {
      if (failure instanceof LocalUsersError && failure.status === 401) { onSessionEnded(); return false }
      setError(failure instanceof Error ? failure.message : 'The change could not be completed.')
      return false
    } finally { setBusy(undefined); setConfirmingDisable(undefined) }
  }

  const create = async (event: FormEvent) => {
    event.preventDefault()
    const name = username.trim().toLowerCase()
    if (!USERNAME.test(name)) return setError('Usernames are 3–32 characters: lowercase letters, digits, “.”, “_” or “-”, starting with a letter.')
    const created = await run('create', async () => {
      const result = await client.create(name, role)
      // Super Admin is granted by a Super Admin after creation, through the audited role change.
      return role === 'Super Admin' ? { ...result, user: (await client.setRole(result.user.id, role)).user } : result
    }, (user) => `Created ${user.username} as ${role}.`, 'New account')
    if (created) { setUsername(''); setRole('Reader'); setCreating(false) }
  }

  const open = (user: LocalUser, next: DrawerTab = 'Account') => {
    setSelectedId(user.id); setTab(next); setConfirmingDisable(undefined); setError(undefined); setNotice('')
  }
  const closeDrawer = () => { setSelectedId(undefined); setConfirmingDisable(undefined) }

  const selfSuper = users?.find((user) => user.username === currentUsername)?.superAdmin === true
  const selected = users?.find(user => user.id === selectedId)
  const needle = query.trim().toLowerCase()
  const visible = users?.filter(user => matches(user, filter) && (!needle || user.username.includes(needle))) ?? []
  // Feedback renders where the operator is working: inside the open drawer, otherwise on the page.
  const feedback = <>
    <div className="local-users-status" role="status" aria-live="polite">{notice}</div>
    {error && <p className="local-users-error" role="alert">{error}</p>}
    {issued && <ResetCodeNotice issued={issued} onDone={() => setIssued(undefined)}/>}
  </>

  return <div className="local-users">
    <header className="page-title"><div><span className="eyebrow">Access</span><h1>Users</h1><p>Local accounts for this Console. Console roles control what a user can see and do in the Console. They grant no Kubernetes access; each cluster's own RBAC decides that.</p></div>
      {access === 'admin' && users && <button type="button" className="primary-button" aria-expanded={creating} onClick={() => { setCreating(!creating); setError(undefined) }}>{creating ? 'Cancel' : 'Create user'}</button>}</header>
    {!selected && feedback}
    {access === 'loading' && <StateMessage kind="loading">Loading users…</StateMessage>}
    {access === 'denied' && <aside className="panel local-users-section"><strong>User administration requires the Administrator role.</strong><p>You can still change your own password below.</p></aside>}
    {access === 'unavailable' && <aside className="panel local-users-section" role="alert"><strong>User management is temporarily unavailable.</strong><p><button type="button" className="secondary-button" onClick={() => { setAccess('loading'); void load() }}>Retry</button></p></aside>}
    {access === 'admin' && users && <>
      {creating && <section className="panel local-users-section" aria-labelledby="create-user-title">
        <div className="panel-title"><div><span className="eyebrow">New account</span><h2 id="create-user-title">Create user</h2></div></div>
        <p>The new user sets their own password with a one-time activation code. Usernames cannot be changed later.</p>
        <form className="local-users-form local-users-create" onSubmit={create}>
          <label><span>Username</span><input value={username} onChange={(event) => setUsername(event.target.value)} autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={32} required autoFocus/></label>
          <label><span>Role</span><select value={role} onChange={(event) => setRole(event.target.value as Role)}><option>Reader</option><option>Administrator</option>{selfSuper && <option>Super Admin</option>}</select></label>
          <div><button type="submit" className="primary-button" disabled={busy === 'create'}>{busy === 'create' ? 'Creating…' : 'Create account'}</button></div>
        </form>
      </section>}
      <section className="panel local-users-section" aria-labelledby="users-title">
        <div className="panel-title"><div><span className="eyebrow">{users.length} {users.length === 1 ? 'account' : 'accounts'}</span><h2 id="users-title">Local users</h2></div></div>
        <div className="local-users-toolbar">
          <label className="local-users-search"><span className="sr-only">Search users</span><input type="search" placeholder="Search by username" value={query} onChange={event => setQuery(event.target.value)}/></label>
          <div className="local-users-filters" role="group" aria-label="Filter users">
            {FILTERS.map(item => <button key={item} type="button" className={`filter-chip ${filter === item ? 'active' : ''}`} aria-pressed={filter === item} onClick={() => setFilter(item)}>
              {item} · {users.filter(user => matches(user, item)).length}</button>)}
          </div>
        </div>
        <DataTable label="Local user accounts" rows={visible} rowKey={user => user.id} onRowClick={user => open(user)}
          empty={<>No accounts match {needle ? `“${query.trim()}”` : 'this filter'}.</>}
          columns={[
            { id: 'username', header: 'Username', rowHeader: true, sortValue: user => user.username,
              cell: user => <>{user.username}{user.username === currentUsername && <small>You</small>}</> },
            { id: 'role', header: 'Role', sortValue: user => roleOf(user), cell: user => roleOf(user) },
            { id: 'status', header: 'Status', sortValue: user => user.enabled ? 'Enabled' : 'Disabled', cell: user => <><span className={`status ${user.enabled ? 'status-ready' : 'status-failed'}`}>{user.enabled ? 'Enabled' : 'Disabled'}</span>{user.resetPending && user.enabled && <small>Password setup pending</small>}</> },
            { id: 'created', header: 'Created', sortValue: user => user.createdAt ? Date.parse(user.createdAt) : 0, cell: user => formatTime(user.createdAt) },
            { id: 'actions', header: 'Actions', hiddenHeader: true, cell: user => <div className="local-users-actions">
              <button type="button" className="secondary-button" aria-label={`Manage ${user.username}`} onClick={() => open(user)}>Manage</button></div> },
          ]}/>
      </section>
    </>}
    {access === 'admin' && directory && directory.federated.length > 0 && <section className="panel local-users-section" aria-labelledby="federated-users-title">
      <div className="panel-title"><div><span className="eyebrow">{directory.federated.length} mapped {directory.federated.length === 1 ? 'identity' : 'identities'}</span><h2 id="federated-users-title">Federated users</h2></div></div>
      <p>Identities that sign in through the identity provider. The Console subject mapping grants their Console permissions; it is owner-controlled configuration and read-only here. Kubernetes access stays with each cluster's RBAC.</p>
      <div className="local-users-table" role="region" aria-label="Federated user identities" tabIndex={0}><table>
        <thead><tr><th scope="col">Name</th><th scope="col">Provider</th><th scope="col">Console permissions</th><th scope="col">Kubernetes accounts</th></tr></thead>
        <tbody>{directory.federated.map(subject => {
          const mapped = subject.kubernetesAccounts
          return <tr key={`${subject.providerId}/${subject.identityId}`}>
            <th scope="row">{subject.displayName}<small>Identity {subject.identityId}</small></th>
            <td>{subject.providerId}</td>
            <td>{subject.permissions.join(', ') || '—'}</td>
            <td>{mapped.length ? mapped.map(account => `${account.clusterName}: ${account.serviceAccount}${account.namespace ? ` (${account.namespace})` : ''}`).join('; ') : 'None'}</td>
          </tr>
        })}</tbody>
      </table></div>
    </section>}
    {access === 'admin' && users && selfSuper && <ConsoleAccess client={client} onSessionEnded={onSessionEnded} native={native}/>}
    {access === 'admin' && users && selfSuper && <AccessAssignments client={client} users={users} directory={directory} onSessionEnded={onSessionEnded} onLoaded={setNative}/>}
    {access === 'admin' && users && <CredentialLifetime client={client} editable={selfSuper} onSessionEnded={onSessionEnded}/>}
    <ChangePassword client={client} onSessionEnded={onSessionEnded}/>
    {selected && (() => {
      const self = selected.username === currentUsername
      const pending = busy?.endsWith(selected.id)
      const protectedSuper = selected.superAdmin === true && !selfSuper
      const tabs: readonly DrawerTab[] = protectedSuper ? DRAWER_TABS.filter(item => item !== 'Kubeconfigs') : DRAWER_TABS
      return <Drawer id="local-user" eyebrow="Local account" title={selected.username} closeLabel={`Close ${selected.username}`} onClose={closeDrawer}>
        <div className="local-users-drawer-status"><span className={`status ${selected.enabled ? 'status-ready' : 'status-failed'}`}>{selected.enabled ? 'Enabled' : 'Disabled'}</span><span>{roleOf(selected)}{self ? ' · You' : ''}</span></div>
        {feedback}
        <Tabs id="local-user" label={`Account ${selected.username}`} tabs={tabs} value={tabs.includes(tab) ? tab : 'Account'} onChange={setTab}>
          {(tabs.includes(tab) ? tab : 'Account') === 'Account' ? <section className="local-users-drawer-section" aria-label={`Account ${selected.username}`}>
            <p>{selected.enabled
              ? selected.resetPending ? 'Password setup pending: the account signs in after its one-time code is redeemed.' : 'Signs in with a password. Console roles grant no Kubernetes access.'
              : 'Disabled: sign-in is blocked and its sessions were ended. Its kubeconfig credentials were revoked; the Kubeconfigs tab shows the state of each one.'}</p>
            <dl className="local-users-details">
              <div><dt>Role</dt><dd><select aria-label={`Role for ${selected.username}`} value={roleOf(selected)} disabled={self || pending || protectedSuper}
                onChange={(event) => run(`role:${selected.id}`, () => client.setRole(selected.id, event.target.value as Role), (changed) => `${changed.username} is now ${roleOf(changed)}. Their sessions were signed out.`)}>
                <option>Reader</option><option>Administrator</option><option disabled={!selfSuper}>Super Admin</option></select></dd></div>
              <div><dt>Status</dt><dd>{selected.enabled ? 'Enabled' : 'Disabled'}{selected.resetPending && selected.enabled ? ' · Password setup pending' : ''}</dd></div>
              <div><dt>Created</dt><dd>{formatTime(selected.createdAt)}</dd></div>
              {selected.mfaEnrolled !== undefined && <div><dt>Authenticator</dt><dd>{selected.mfaEnrolled ? 'Enrolled (TOTP)' : 'Not enrolled · enrols at next sign-in'}</dd></div>}
            </dl>
            {directory && <section className="local-users-drawer-subsection" aria-label={`Kubernetes accounts of ${selected.username}`}>
              <h3>Kubernetes accounts</h3>
              <KubernetesAccounts accounts={directory?.localAccounts.filter(account => account.accountId === selected.id) ?? []}/>
            </section>}
            {self ? <p className="local-users-hint">Your own role and status are changed by another administrator. Change your password below the user list.</p>
              : <div className="local-users-actions local-users-drawer-actions">
                {selected.enabled && <button type="button" className="secondary-button" disabled={pending} onClick={() => run(`reset:${selected.id}`, () => client.reset(selected.id), (changed) => `Issued a one-time code for ${changed.username}. Their sessions were signed out.`, 'Password reset')}>Reset password</button>}
                {selected.mfaEnrolled && <button type="button" className="secondary-button" disabled={pending} onClick={() => run(`reset-mfa:${selected.id}`, () => client.resetMfa(selected.id), (changed) => `Reset the authenticator of ${changed.username}. Their sessions were signed out; they enrol a new authenticator at next sign-in.`)}>Reset MFA</button>}
                {selected.enabled
                  ? confirmingDisable === selected.id
                    ? <><button type="button" className="secondary-button local-users-danger" disabled={pending} onClick={() => run(`disable:${selected.id}`, () => client.disable(selected.id), (changed) => `Disabled ${changed.username} and signed out their sessions.`)}>Confirm disable</button>
                      <button type="button" className="secondary-button" disabled={pending} onClick={() => setConfirmingDisable(undefined)}>Cancel</button></>
                    : <button type="button" className="secondary-button" disabled={pending} onClick={() => setConfirmingDisable(selected.id)}>Disable</button>
                  : <button type="button" className="secondary-button" disabled={pending} onClick={() => run(`enable:${selected.id}`, () => client.enable(selected.id), (changed) => `Enabled ${changed.username}. They set a new password with the one-time code.`, 'Account enabled')}>Enable</button>}
              </div>}
            {confirmingDisable === selected.id && <p className="local-users-warning">Disabling signs {selected.username} out everywhere and ends all of their kubeconfig credentials.</p>}
          </section>
            : <UserCredentials client={client} user={selected} onSessionEnded={onSessionEnded}/>}
        </Tabs>
      </Drawer>
    })()}
  </div>
}
