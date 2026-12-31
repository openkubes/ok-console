import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LocalUsers from './LocalUsers'
import { LocalUsersError, type AccessAssignment, type AssignmentList, type Directory, type LocalUser } from './localUsersClient'

// ADR-046 amendment (final access model): the Super Admin "Cluster access" panel on the Users page. One form (User,
// Cluster, Namespaces, Access level); a list grouped by user → cluster with per-namespace status; "Remove access" and a
// separate "Revoke kubeconfigs".
const root: LocalUser = { id: '00000000-0000-4000-8000-000000000001', username: 'root', enabled: true, administrator: true, superAdmin: true, resetPending: false }
const dev: LocalUser = { id: '00000000-0000-4000-8000-000000000002', username: 'dev-one', enabled: true, administrator: false, resetPending: false }
const off: LocalUser = { id: '00000000-0000-4000-8000-000000000003', username: 'gone', enabled: false, administrator: false, resetPending: false }
const directory: Directory = { localAccounts: [], federated: [{ identityId: 'own-id', displayName: 'Own Operator', providerId: 'kc', permissions: [], kubernetesAccounts: [] }] }
const base = { clusterId: 'cluster-native', clusterName: 'native', method: 'Local' as const, identityId: dev.id, serviceAccount: 'ok-dev-000000000001',
  owner: 'console' as const, serviceAccountStatus: 'Created', createdBy: root.id, createdAt: '2026-12-25T10:00:00Z', revision: 2 }
const demo: AccessAssignment = { ...base, id: 'a-1', scope: 'Namespace', namespace: 'demo', level: 'Editor', state: 'Applied', namespaces: [{ name: 'demo', status: 'Applied' }] }
const everywhere: AccessAssignment = { ...base, id: 'a-2', scope: 'All', namespace: null, level: 'Viewer', state: 'Applied', namespaces: [
  { name: 'default', status: 'Applied' }, { name: 'demo', status: 'Applied' }, { name: 'kube-system', status: 'Skipped', reason: 'protected' },
  { name: 'legacy', status: 'Skipped', reason: 'pod-security-not-restricted' }] }
const ready: AssignmentList = { assignments: [demo, everywhere, { ...demo, id: 'a-0', state: 'Revoked', revokedAt: '2026-12-25T09:00:00Z' }],
  clusters: [{ clusterId: 'cluster-native', clusterName: 'native', writer: 'Ready', levels: ['Viewer', 'Editor'], fullAdministration: false,
    namespaces: [{ name: 'default', editor: false, editorReason: 'pod-security-not-restricted' }, { name: 'demo', editor: true }, { name: 'team-a', editor: true }] }],
  protectedNamespaces: ['kube-system', 'openkubes-*'] }
const client = (overrides = {}) => ({
  list: vi.fn(async () => [root, dev, off]),
  directory: vi.fn(async () => directory),
  policy: vi.fn(async () => ({ lifetimeDays: 30 as number | null, updatedAt: '2026-12-19T10:00:00Z' })),
  assignments: vi.fn(async (): Promise<AssignmentList | undefined> => ready),
  assign: vi.fn(async () => ({ assignments: [demo], applied: true })),
  revokeAssignment: vi.fn(async () => ({ assignment: { ...demo, state: 'Revoked' as const }, revoked: true })),
  credentials: vi.fn(async () => ({ user: dev, credentials: [
    { grantId: 'g-1', issuedAt: '2026-12-25T10:00:00Z', expiresAt: null, state: 'Active', kind: 'native' },
    { grantId: 'g-2', issuedAt: '2026-12-25T10:00:00Z', expiresAt: null, state: 'Revoked', kind: 'native' },
    { grantId: 'g-3', issuedAt: '2026-12-25T10:00:00Z', expiresAt: null, state: 'Active' }] })),
  revokeCredential: vi.fn(async () => ({ user: dev, credentials: [] })),
  consoleAccess: vi.fn(async () => undefined),
  ...overrides,
}) as never
const fn = (api: unknown, name: string) => (api as Record<string, ReturnType<typeof vi.fn>>)[name]
const panel = async () => (await screen.findByRole('heading', { name: 'Cluster access' })).closest('section')!

describe('Cluster access (Super Admin)', () => {
  it('UAM-1 M4: the Console access panel shows the same Cluster access per user and follows changes made here', async () => {
    const view = { levels: ['Viewer'], grants: [], users: [{ key: `local:${dev.id}`, displayName: 'dev-one', source: 'Local', origins: ['local'], enabled: true, nativeIdentity: { method: 'Local', identityId: dev.id } }] }
    const api = client({ consoleAccess: vi.fn(async () => view), assignments: vi.fn()
      .mockResolvedValueOnce(ready).mockResolvedValue({ ...ready, assignments: [everywhere] }) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const consoleAccess = (await screen.findByRole('heading', { name: 'Console access' })).closest('section')!
    const devGroup = await within(consoleAccess).findByRole('region', { name: 'Console access of dev-one (Local)' })
    await waitFor(() => expect(devGroup).toHaveTextContent('Cluster access (kubeconfig), managed separately under Cluster access: Editor in demo on native; Viewer in all namespaces except protected ones on native.'))
    fireEvent.click(within(await panel()).getByRole('button', { name: /Remove access of dev-one.* in demo on native/ }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Remove/ }))
    await waitFor(() => expect(within(consoleAccess).getByRole('region', { name: 'Console access of dev-one (Local)' }))
      .toHaveTextContent('managed separately under Cluster access: Viewer in all namespaces except protected ones on native.'))
    expect(fn(api, 'revokeAssignment')).toHaveBeenCalledWith('a-1')
  })

  it('lists access grouped by user and cluster with per-namespace status and the owner switch', async () => {
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={client()}/>)
    const section = await panel()
    const clusterList = within(section).getByRole('list', { name: 'Clusters' })
    expect(within(clusterList).getByRole('listitem', { name: 'native: Ready' })).toHaveTextContent('Full administration: not enabled')
    const table = within(section).getByRole('region', { name: 'Access of dev-one (Local) on native' })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map(item => within(item).getByRole('rowheader').textContent)).toEqual(['All namespaces (except protected)', 'demo'])
    expect(rows[0]).toHaveTextContent('Viewer')
    expect(rows[0]).toHaveTextContent('Applied in 2')
    expect(rows[0]).toHaveTextContent('legacy: skipped — Editor needs Pod Security "restricted" on the namespace')
    // Protected namespaces of an all-namespaces assignment are not listed as problems.
    expect(rows[0]).not.toHaveTextContent('kube-system')
    expect(rows[1]).toHaveTextContent('Editor')
    expect(within(section).getByText('1 removed assignment is kept for audit.')).toBeInTheDocument()
  })

  it('assigns Viewer or Editor in chosen namespaces with one form; Editor marks Viewer-only namespaces', async () => {
    const api = client()
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    const user = within(form).getByRole('combobox', { name: 'User' })
    expect(within(user).getAllByRole('option').map(option => option.textContent)).toEqual(['Choose a user…', 'root (Local)', 'dev-one (Local)', 'Own Operator (kc)'])
    fireEvent.change(user, { target: { value: `Local:${dev.id}` } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    const namespaces = within(form).getByRole('group', { name: 'Namespaces' })
    // Only assignable namespaces are offered; protected ones never are.
    expect(within(namespaces).getAllByRole('checkbox').map(box => box.closest('label')!.textContent)).toEqual(['All namespaces (except protected)', 'default', 'demo', 'team-a'])
    expect(within(form).getByRole('radio', { name: /^Viewer — Read workloads, pods, logs, services, config and events\. No changes and no Secrets\.$/ })).toBeChecked()
    expect(within(form).getByRole('radio', { name: /^Editor — Viewer plus create, change, scale, restart and delete/ })).toBeInTheDocument()
    fireEvent.click(within(form).getByRole('radio', { name: /^Editor/ }))
    expect(within(namespaces).getByText('default (Viewer only: Editor needs Pod Security "restricted" on the namespace)')).toBeInTheDocument()
    fireEvent.click(within(namespaces).getByRole('checkbox', { name: /^default/ }))
    expect(within(form).getByRole('button', { name: 'Assign access' })).toBeDisabled()
    fireEvent.click(within(namespaces).getByRole('checkbox', { name: /^default/ }))
    fireEvent.click(within(namespaces).getByRole('checkbox', { name: 'team-a' }))
    fireEvent.click(within(namespaces).getByRole('checkbox', { name: 'demo' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    await waitFor(() => expect(fn(api, 'assign')).toHaveBeenCalledWith({ method: 'Local', identityId: dev.id, clusterId: 'cluster-native', level: 'Editor', namespaces: ['demo', 'team-a'] }))
    expect(await within(section).findByRole('status')).toHaveTextContent('dev-one (Local) now has Editor access in demo, team-a on native.')
  })

  it('OK-294: an all-namespaces record that binds no namespace is a warning, never green, and a zero-namespace result is not a success', async () => {
    const nothing: AccessAssignment = { ...base, id: 'a-9', scope: 'All', namespace: null, level: 'Editor', state: 'Applied', namespaces: [
      { name: 'kube-system', status: 'Skipped', reason: 'protected' }, { name: 'ok-ai', status: 'Skipped', reason: 'protected' },
      { name: 'legacy', status: 'Skipped', reason: 'pod-security-not-restricted' }] }
    const api = client({ assignments: vi.fn(async () => ({ ...ready, assignments: [nothing] })), assign: vi.fn(async () => ({ assignments: [nothing], applied: true })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    const row = within(within(section).getByRole('region', { name: 'Access of dev-one (Local) on native' })).getAllByRole('row')[1]
    const status = within(row).getByText('No namespace qualifies')
    expect(status).toHaveClass('status-pending')
    expect(row).not.toHaveTextContent('Applied in 0')
    expect(row).toHaveTextContent('This access grants nothing and no kubeconfig can be issued for it.')
    expect(row).toHaveTextContent('2 protected namespaces skipped')
    expect(row).toHaveTextContent('legacy: skipped — Editor needs Pod Security "restricted" on the namespace')
    fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    fireEvent.change(within(form).getByRole('combobox', { name: 'User' }), { target: { value: 'OIDC:own-id' } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All namespaces (except protected)' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    expect(await within(section).findByText(/got no access on native: no namespace qualifies/)).toBeInTheDocument()
    expect(within(section).queryByText(/now has Viewer access/)).not.toBeInTheDocument()
  })

  it('assigns all namespaces except protected ones', async () => {
    const api = client()
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    fireEvent.change(within(form).getByRole('combobox', { name: 'User' }), { target: { value: 'OIDC:own-id' } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All namespaces (except protected)' }))
    expect(within(form).getByRole('checkbox', { name: 'demo' })).toBeDisabled()
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    await waitFor(() => expect(fn(api, 'assign')).toHaveBeenCalledWith({ method: 'OIDC', identityId: 'own-id', clusterId: 'cluster-native', level: 'Viewer', allNamespaces: true }))
  })

  it('removes access after confirmation and reports only an observed removal', async () => {
    const api = client({ revokeAssignment: vi.fn(async () => ({ assignment: { ...demo, namespaces: [{ name: 'demo', status: 'Applied', reason: 'removal-unconfirmed' }] }, revoked: false })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove access of dev-one (Local) in demo on native' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent('Remove Editor access of dev-one (Local) in demo on native?')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove access' }))
    // UAM-3a: requested, not confirmed; never reported as removed.
    expect(await screen.findByText(/^Removal requested, not confirmed yet: Kubernetes did not confirm every deletion yet \(demo\)\./)).toBeInTheDocument()
    expect(screen.queryByText(/Kubernetes confirmed the removal/)).not.toBeInTheDocument()
    // m5: the all-namespaces record keeps the same ServiceAccount, so the kubeconfigs stay (with only those rights).
    expect(screen.getByText(/the person keeps their other access on this cluster and their kubeconfigs/)).toBeInTheDocument()
    expect(screen.queryByText(/its kubeconfigs are being revoked/)).not.toBeInTheDocument()
    expect(fn(api, 'revokeAssignment')).toHaveBeenCalledWith('a-1')
    expect(fn(api, 'revokeCredential')).not.toHaveBeenCalled()
  })

  it('N3: a Failed record of the same person does not keep the ServiceAccount, so kubeconfigs are revoked with the removal', async () => {
    const api = client({ assignments: vi.fn(async () => ({ ...ready, assignments: [demo, { ...everywhere, state: 'Failed' as const }] })),
      revokeAssignment: vi.fn(async () => ({ assignment: { ...demo, namespaces: [{ name: 'demo', status: 'Applied', reason: 'removal-unconfirmed' }] }, revoked: false })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove access of dev-one (Local) in demo on native' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove access' }))
    expect(await screen.findByText(/its kubeconfigs are being revoked/)).toBeInTheDocument()
  })

  it('revokes kubeconfigs separately: only active native credentials, never the access', async () => {
    const api = client()
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const group = within(await screen.findByRole('region', { name: 'Access of dev-one (Local)' }))
    fireEvent.click(group.getByRole('button', { name: 'Revoke kubeconfigs' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Revoke kubeconfigs' }))
    expect(await screen.findByText('Revocation of 1 kubeconfig of dev-one was requested. Their access is unchanged; they can download a new kubeconfig.')).toBeInTheDocument()
    expect(fn(api, 'revokeCredential').mock.calls).toEqual([[dev.id, 'g-1']])
    expect(fn(api, 'revokeAssignment')).not.toHaveBeenCalled()
  })

  it('shows the owner switch per cluster and is read-only without a writer', async () => {
    const readOnly = client({ assignments: vi.fn(async () => ({ ...ready, clusters: [{ ...ready.clusters[0], writer: 'NotConfigured', namespaces: [], fullAdministration: true }] })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={readOnly}/>)
    expect(await screen.findByRole('note')).toHaveTextContent('No cluster is ready for access management yet.')
    expect(screen.getByRole('listitem', { name: 'native: Degraded' })).toHaveTextContent('No Console writer is configured')
    expect(screen.getByRole('list', { name: 'Clusters' })).toHaveTextContent('Full administration: enabled by cluster owner')
    expect(screen.queryByRole('button', { name: 'Assign access' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Remove access of/ })).toBeNull()
  })

  it('shows fixed server reasons in plain language', async () => {
    const api = client({ assign: vi.fn(async () => { throw new LocalUsersError('Editor needs namespaces that enforce Pod Security "restricted" and whose default ServiceAccount has no grants. Choose Viewer or other namespaces.', 400, 'EDITOR_NOT_ALLOWED') }) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Assign access' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'User' }), { target: { value: `Local:${dev.id}` } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'team-a' }))
    fireEvent.click(within(screen.getByRole('form', { name: 'Assign cluster access' })).getByRole('button', { name: 'Assign access' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Editor needs namespaces that enforce Pod Security "restricted"')
  })

  it('lists every activated cluster with its Native Access readiness and next step, and offers only Ready clusters (UAM-3a)', async () => {
    const clusters: AssignmentList['clusters'] = [
      { ...ready.clusters[0], binding: 'Local', state: 'Ready', reasons: [], action: 'none', source: 'ProfileFile', assignable: true },
      { clusterId: 'cluster-shared', clusterName: 'shared', writer: 'NotConfigured', namespaces: [], levels: ['Viewer', 'Editor'], fullAdministration: false,
        binding: 'Outbound', state: 'NotSetUp', reasons: [{ reason: 'not-set-up' }], action: 'setup', assignable: false },
      { clusterId: 'cluster-ai', clusterName: 'ai', writer: 'NotReady', namespaces: [], levels: ['Viewer', 'Editor'], fullAdministration: false,
        binding: 'Pull', state: 'Degraded', reasons: [{ role: 'issuer', reason: 'credentials-expired', cause: 'api-unreachable' }],
        action: 'egress', source: 'Console', apiServer: 'https://10.0.0.5:6443', assignable: false },
    ]
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={client({ assignments: vi.fn(async () => ({ ...ready, clusters })) })}/>)
    const list = await screen.findByRole('list', { name: 'Clusters' })
    expect(within(list).getByRole('listitem', { name: 'native: Ready' })).toHaveTextContent('Local Cluster')
    expect(within(list).getByRole('listitem', { name: 'shared: Not set up' })).toHaveTextContent('Outbound registration')
    expect(within(list).getByRole('listitem', { name: 'shared: Not set up' })).toHaveTextContent('the cluster owner runs the access setup')
    const degraded = within(list).getByRole('listitem', { name: 'ai: Degraded' })
    expect(degraded).toHaveTextContent('Issuer: its credentials expired; they must be renewed by the cluster owner (the API server was unreachable).')
    expect(degraded).toHaveTextContent('The Console never changes network policy. API server: https://10.0.0.5:6443')
    expect(degraded).toHaveTextContent('Credentials managed by the Console')
    fireEvent.click(screen.getByRole('button', { name: 'Assign access' }))
    const options = within(screen.getByRole('combobox', { name: 'Cluster' })).getAllByRole('option').map(item => item.textContent)
    expect(options).toEqual(['Choose a cluster…', 'native'])
  })

  it('is not shown to an Administrator who is not a Super Admin', async () => {
    const api = client({ list: vi.fn(async () => [{ ...root, superAdmin: false }, dev]) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    await screen.findByRole('region', { name: 'Local user accounts' })
    expect(screen.queryByRole('heading', { name: 'Cluster access' })).toBeNull()
    expect(fn(api, 'assignments')).not.toHaveBeenCalled()
  })
})

describe('UAM-3a attended onboarding (Super Admin)', () => {
  const notSetUp = { clusterId: 'cluster-pull-b', clusterName: 'pull-b', writer: 'NotConfigured' as const, levels: ['Viewer' as const, 'Editor' as const],
    fullAdministration: false, namespaces: [], binding: 'Pull' as const, state: 'NotSetUp' as const, reasons: [{ reason: 'not-set-up' }], action: 'setup' as const, assignable: false }
  const submission = { apiServer: 'https://192.0.2.20:6443', caSha256: 'a'.repeat(64), audience: 'https://kubernetes.default.svc.cluster.local',
    issuerUid: '00000000-0000-4000-8000-000000000002', writerUid: '00000000-0000-4000-8000-000000000003', tokensExpireAt: '2026-12-30T13:00:00Z',
    checks: ['claims', 'authenticated', 'cluster-uid', 'least-privilege', 'setup-matches'] }
  const listWith = (onboarding: AssignmentList['onboarding'], cluster: AssignmentList['clusters'][number] = notSetUp) => ({ ...ready, clusters: [...ready.clusters, cluster], onboarding })

  it('starts onboarding with a fresh authentication and shows the owner script once', async () => {
    const api = client({ assignments: vi.fn(async () => listWith({ requests: [], profiles: [] })),
      startOnboarding: vi.fn(async () => ({ request: { id: 'r-1', clusterId: 'cluster-pull-b', kind: 'Setup', state: 'Open', audience: submission.audience,
        expiresAt: '2026-12-30T12:30:00Z' }, code: 'okon_x', script: '#!/bin/sh\n# OpenKubes Native Access onboarding for cluster pull-b\n' })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(await within(section).findByRole('button', { name: 'Set up Native Access on pull-b' }))
    const form = within(section).getByRole('form', { name: 'Set up Native Access on pull-b' })
    fireEvent.change(within(form).getByLabelText('Your password'), { target: { value: 'secret-password' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: /full administration/ }))
    fireEvent.click(within(form).getByRole('button', { name: 'Create code and script' }))
    await waitFor(() => expect(fn(api, 'startOnboarding')).toHaveBeenCalledWith({ clusterId: 'cluster-pull-b', superAdminClusterAdmin: true,
      reauthentication: { password: 'secret-password' } }))
    const script = await within(section).findByRole('region', { name: 'Owner script for pull-b' })
    expect(within(script).getByRole('textbox', { name: 'Owner script' })).toHaveValue('#!/bin/sh\n# OpenKubes Native Access onboarding for cluster pull-b\n')
    expect(within(script).getByText(/Shown once/)).toBeInTheDocument()
  })

  it('Renew starts from the cluster\'s full-administration state and warns before removing it (M2)', async () => {
    const active = { ...notSetUp, state: 'Ready' as const, reasons: [], action: undefined, assignable: true }
    const profile = { clusterId: 'cluster-pull-b', generation: 2, state: 'Active' as const, audience: submission.audience, apiServer: submission.apiServer,
      caSha256: submission.caSha256, approvedAt: '2026-12-30T12:00:00Z', fullAdministration: true }
    const api = client({ assignments: vi.fn(async () => listWith({ requests: [], profiles: [profile] }, active as never)),
      startOnboarding: vi.fn(async () => ({ request: { id: 'r-2', clusterId: 'cluster-pull-b', kind: 'Renew', state: 'Open', audience: submission.audience,
        expiresAt: '2026-12-30T12:30:00Z' }, code: 'okon_y', script: '#!/bin/sh\n' })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(await within(section).findByRole('button', { name: 'Renew credentials of pull-b' }))
    const form = within(section).getByRole('form', { name: 'Renew Native Access on pull-b' })
    const keep = within(form).getByRole('checkbox', { name: /Keep full administration/ })
    expect(keep).toBeChecked()
    expect(within(form).queryByRole('note')).toBeNull()
    fireEvent.click(keep)
    expect(within(form).getByRole('note')).toHaveTextContent(/removes full administration/)
    fireEvent.click(keep)
    fireEvent.change(within(form).getByLabelText('Your password'), { target: { value: 'secret-password' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Create code and script' }))
    await waitFor(() => expect(fn(api, 'startOnboarding')).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'cluster-pull-b', superAdminClusterAdmin: true })))
  })

  it('reviews the verified submission and approves it with a fresh authentication; a profile-file cluster offers no onboarding', async () => {
    const waiting = { ...notSetUp, state: 'WaitingForApproval' as const, reasons: [{ reason: 'waiting-for-approval' }], action: 'approve' as const }
    const api = client({ assignments: vi.fn(async () => listWith({ requests: [{ id: 'r-1', clusterId: 'cluster-pull-b', kind: 'Setup', state: 'Submitted',
      audience: submission.audience, superAdminClusterAdmin: false, createdAt: '2026-12-30T12:00:00Z', expiresAt: '2026-12-30T12:40:00Z', submission }], profiles: [] }, waiting)),
    approveOnboarding: vi.fn(async () => ({ clusterId: 'cluster-pull-b', generation: 1, state: 'Active', replaced: false })), rejectOnboarding: vi.fn() })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    expect(within(section).queryByRole('button', { name: /Native Access on native/ })).not.toBeInTheDocument()
    fireEvent.click(await within(section).findByRole('button', { name: 'Review submission for pull-b' }))
    const form = within(section).getByRole('form', { name: 'Review submission for pull-b' })
    expect(form).toHaveTextContent('https://192.0.2.20:6443')
    expect(form).toHaveTextContent('Neither identity holds more than the access setup grants')
    fireEvent.change(within(form).getByLabelText('Your password'), { target: { value: 'secret-password' } })
    fireEvent.change(within(form).getByLabelText('Authenticator code (if you use one)'), { target: { value: '123456' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(fn(api, 'approveOnboarding')).toHaveBeenCalledWith('r-1', { password: 'secret-password', code: '123456' }))
    expect(await within(section).findByText(/Native Access on pull-b is active \(generation 1\)/)).toBeInTheDocument()
  })
})

describe('UAM-3a D5: assignment on several named clusters', () => {
  it('applies the same access on each chosen cluster and reports each cluster', async () => {
    const second = { ...ready.clusters[0], clusterId: 'cluster-pull-b', clusterName: 'pull-b' }
    const api = client({ assignments: vi.fn(async () => ({ ...ready, clusters: [...ready.clusters, second] })),
      assignMany: vi.fn(async () => ({ results: [{ clusterId: 'cluster-native', applied: true, assignments: [demo] },
        { clusterId: 'cluster-pull-b', error: 'NAMESPACE_NOT_FOUND', status: 400 }] })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(await within(section).findByRole('button', { name: /Assign/ }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    fireEvent.change(within(form).getByLabelText('User'), { target: { value: `Local:${dev.id}` } })
    fireEvent.change(within(form).getByLabelText('Cluster'), { target: { value: 'cluster-native' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: 'demo' }))
    fireEvent.click(within(within(form).getByRole('group', { name: 'Also apply to' })).getByRole('checkbox', { name: 'pull-b' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    await waitFor(() => expect(fn(api, 'assignMany')).toHaveBeenCalledWith({ method: 'Local', identityId: dev.id, clusterIds: ['cluster-native', 'cluster-pull-b'],
      level: 'Viewer', namespaces: ['demo'] }))
    const alert = await within(section).findByRole('alert')
    expect(alert).toHaveTextContent('dev-one (Local) now has Viewer access on native.')
    expect(alert).toHaveTextContent('Not granted on pull-b (One of the chosen namespaces no longer exists.')
  })
})

describe('UAM-3b: cluster-wide read for all namespaces', () => {
  const wide: AccessAssignment = { ...everywhere, id: 'a-3', level: 'Viewer', namespaces: [
    { name: 'kube-system', status: 'Skipped', reason: 'protected' }, { name: 'ok-ai', status: 'Skipped', reason: 'protected' }], clusterRead: { status: 'Applied' } }
  const row = async (assignments: AccessAssignment[], clusterRead = 'Ready') => {
    const api = client({ assignments: vi.fn(async () => ({ ...ready, assignments, clusters: [{ ...ready.clusters[0], clusterRead }] })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    return { section, api, row: within(within(section).getByRole('region', { name: 'Access of dev-one (Local) on native' })).getAllByRole('row')[1] }
  }

  it('an all-namespaces record with cluster-wide read and no namespace binding is access, not the OK-294 warning', async () => {
    const { row: line } = await row([wide])
    expect(within(line).getByText('Cluster-wide read · Viewer in 0')).toHaveClass('status-ready')
    expect(line).not.toHaveTextContent('No namespace qualifies')
    expect(line).toHaveTextContent('kubectl get pods -A, namespaces, nodes, PersistentVolumes and StorageClasses')
    expect(line).toHaveTextContent('without Secrets, ConfigMaps, pod logs or VirtualMachines')
  })

  it('a cluster on the earlier access setup: namespace access only, with the owner\'s next step', async () => {
    const { row: line } = await row([{ ...everywhere, clusterRead: { status: 'Skipped', reason: 'access-setup-update-required' } }], 'UpdateRequired')
    expect(within(line).getByText('Applied in 2')).toBeInTheDocument()
    expect(line).toHaveTextContent('Cluster-wide read needs the current access setup on this cluster: the cluster owner renews it.')
  })

  it('an altered cluster viewer role switches cluster-wide read off and says so', async () => {
    const { row: line } = await row([{ ...wide, namespaces: [{ name: 'demo', status: 'Applied' }], clusterRead: { status: 'Skipped', reason: 'access-setup-changed' } }], 'Changed')
    expect(line).toHaveTextContent('Cluster-wide read is off: the cluster viewer role or the writer guard on this cluster was changed outside the Console.')
  })

  it('the form explains cluster-wide read for all namespaces, per cluster setup', async () => {
    for (const [support, text] of [['Ready', 'Cluster-wide read: kubectl get pods -A'], ['UpdateRequired', 'predates cluster-wide read']] as const) {
      const { section } = await row([wide], support)
      fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
      const form = within(section).getByRole('form', { name: 'Assign cluster access' })
      fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
      fireEvent.click(within(form).getByRole('checkbox', { name: 'All namespaces (except protected)' }))
      expect(within(form).getByRole('note')).toHaveTextContent(text)
      cleanup()
    }
  })

  it('a Viewer all-namespaces result with only cluster-wide read is reported as granted', async () => {
    const api = client({ assign: vi.fn(async () => ({ assignments: [wide], applied: true })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    fireEvent.change(within(form).getByRole('combobox', { name: 'User' }), { target: { value: `Local:${dev.id}` } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All namespaces (except protected)' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    expect(await within(section).findByText(/now has Viewer access in all namespaces \(cluster-wide read/)).toBeInTheDocument()
  })

  it('selects all Ready clusters at once (named clusters; later ones not included)', async () => {
    const clusters = [ready.clusters[0], { ...ready.clusters[0], clusterId: 'cluster-b', clusterName: 'b' }, { ...ready.clusters[0], clusterId: 'cluster-c', clusterName: 'c' },
      { ...ready.clusters[0], clusterId: 'cluster-d', clusterName: 'd', writer: 'NotReady' as const }]
    const api = client({ assignments: vi.fn(async () => ({ ...ready, clusters })),
      assignMany: vi.fn(async () => ({ results: ['cluster-native', 'cluster-b', 'cluster-c'].map(clusterId => ({ clusterId, applied: true, assignments: [wide] })) })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign access' }))
    const form = within(section).getByRole('form', { name: 'Assign cluster access' })
    fireEvent.change(within(form).getByRole('combobox', { name: 'User' }), { target: { value: `Local:${dev.id}` } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All namespaces (except protected)' }))
    const group = within(form).getByRole('group', { name: 'Also apply to' })
    fireEvent.click(within(group).getByRole('checkbox', { name: 'All ready clusters (2)' }))
    expect(within(group).getByRole('checkbox', { name: 'b' })).toBeChecked()
    expect(within(group).queryByRole('checkbox', { name: 'd' })).not.toBeInTheDocument()
    expect(group).toHaveTextContent('Clusters set up later are not included.')
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    await waitFor(() => expect(fn(api, 'assignMany')).toHaveBeenCalledWith({ method: 'Local', identityId: dev.id, clusterIds: ['cluster-native', 'cluster-b', 'cluster-c'],
      level: 'Viewer', allNamespaces: true }))
  })
})
