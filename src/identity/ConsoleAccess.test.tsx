import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConsoleAccess } from './ConsoleAccess'
import { parseNamespaces } from './consoleAccessClusters'
import { LocalUsersError, type ConsoleAccessView } from './localUsersClient'

// UAM-1 M1 (ADR-Platform-052): the Super Admin "Console access" panel. User → clusters → all or selected namespaces → Viewer.
const view: ConsoleAccessView = {
  levels: ['Viewer'],
  users: [
    { key: 'local:1', displayName: 'admin', source: 'Local', origins: ['local'], enabled: true, nativeIdentity: { method: 'Local', identityId: '1' } },
    { key: 'oidc:alice', displayName: 'Alice', source: 'Federated', origins: ['signed-in'], enabled: true, lastSignInAt: '2026-12-30T01:00:00Z' },
    // Mapped in the configuration and signed in since: the signed-in key is canonical; never "waiting".
    { key: 'oidc:op-row', displayName: 'Operator', source: 'Federated', origins: ['configuration', 'signed-in'], enabled: true, nativeIdentity: { method: 'OIDC', identityId: 'operator' } },
  ],
  grants: [
    { id: 'g-1', user: 'oidc:op-row', displayName: 'Operator', source: 'Federated', clusterId: 'cluster-prod', namespaceScope: 'All', namespaces: [], level: 'Viewer', state: 'Active', createdAt: '2026-12-30T00:00:00Z' },
    { id: 'g-0', user: 'oidc:op-row', displayName: 'Operator', source: 'Federated', clusterId: 'cluster-ai', namespaceScope: 'Selected', namespaces: ['x'], level: 'Viewer', state: 'Revoked', createdAt: '2026-12-29T00:00:00Z', revokedAt: '2026-12-29T01:00:00Z' },
  ],
}
const clusters = [{ id: 'cluster-prod', name: 'prod-eu' }, { id: 'cluster-ai', name: 'ai-lab' }, { id: 'cluster-shared', name: 'shared-dev' }]
const client = (overrides = {}) => ({
  consoleAccess: vi.fn(async () => view),
  grantConsoleAccess: vi.fn(async () => ({ ...view, granted: ['g-2'] })),
  revokeConsoleAccess: vi.fn(async () => ({ ...view, grants: [], revoked: 'g-1' })),
  ...overrides,
}) as never
const fn = (api: unknown, name: string) => (api as Record<string, ReturnType<typeof vi.fn>>)[name]
const panel = async () => (await screen.findByRole('heading', { name: 'Console access' })).closest('section')!

describe('Console access (Super Admin)', () => {
  it('lists active grants by user with cluster names, says who waits for access, and counts removed grants', async () => {
    render(<ConsoleAccess client={client()} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = await panel()
    const table = await within(section).findByRole('region', { name: 'Console access of oidc:op-row · Operator (Single sign-on)' })
    await waitFor(() => expect(within(table).getByRole('rowheader')).toHaveTextContent('prod-eu'))
    expect(table).toHaveTextContent('All namespaces, including cluster resources')
    expect(table).toHaveTextContent('Viewer')
    expect(within(section).getByRole('note')).toHaveTextContent('Signed in, waiting for access: oidc:alice · Alice (Single sign-on).')
    expect(section).toHaveTextContent('1 removed grant is kept for audit.')
    expect(section).toHaveTextContent('It does not create a kubeconfig')
  })

  it('assigns a single sign-on user to several clusters with selected namespaces as Viewer', async () => {
    const api = client()
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign Console access' }))
    const form = within(section).getByRole('form', { name: 'Assign Console access' })
    fireEvent.change(within(form).getByRole('combobox'), { target: { value: 'oidc:alice' } })
    fireEvent.click(await within(form).findByRole('checkbox', { name: 'ai-lab' }))
    fireEvent.click(within(form).getByRole('checkbox', { name: 'shared-dev' }))
    fireEvent.click(within(form).getByRole('radio', { name: /Selected namespaces/ }))
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'team-b, team-a team-a' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Assign Console access' }))
    await waitFor(() => expect(fn(api, 'grantConsoleAccess')).toHaveBeenCalledWith({ user: 'oidc:alice', clusterIds: ['cluster-ai', 'cluster-shared'],
      namespaceScope: 'Selected', namespaces: ['team-a', 'team-b'], level: 'Viewer' }))
    expect(await within(section).findByRole('status')).toHaveTextContent('oidc:alice · Alice (Single sign-on) can now see team-a, team-b on ai-lab, shared-dev as Viewer. It applies on their next page load; no restart is needed.')
  })

  it('defaults to all namespaces, grants All clusters including later ones, and refuses invalid namespace names before sending', async () => {
    const api = client()
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = await panel()
    fireEvent.click(within(section).getByRole('button', { name: 'Assign Console access' }))
    const form = within(section).getByRole('form', { name: 'Assign Console access' })
    fireEvent.change(within(form).getByRole('combobox'), { target: { value: 'local:1' } })
    fireEvent.click(await within(form).findByRole('radio', { name: /All clusters/ }))
    expect(within(form).queryByRole('checkbox', { name: 'ai-lab' })).not.toBeInTheDocument()
    fireEvent.click(within(form).getByRole('radio', { name: /Selected namespaces/ }))
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'Bad_Name' } })
    expect(within(form).getByRole('alert')).toHaveTextContent('Not a valid namespace name: Bad_Name')
    fireEvent.click(within(form).getByRole('button', { name: 'Assign Console access' }))
    expect(fn(api, 'grantConsoleAccess')).not.toHaveBeenCalled()
    fireEvent.click(within(form).getByRole('radio', { name: /All namespaces/ }))
    fireEvent.click(within(form).getByRole('button', { name: 'Assign Console access' }))
    await waitFor(() => expect(fn(api, 'grantConsoleAccess')).toHaveBeenCalledWith({ user: 'local:1', allClusters: true,
      namespaceScope: 'All', namespaces: [], level: 'Viewer' }))
    expect(await within(section).findByRole('status')).toHaveTextContent('admin can now see all namespaces on all clusters, including clusters registered later, as Viewer.')
  })

  it('lists an All-clusters grant first as "All clusters" and switches See all clusters per user', async () => {
    const withAll: ConsoleAccessView = { ...view, grants: [...view.grants, { id: 'g-3', user: 'oidc:op-row', displayName: 'Operator', source: 'Federated',
      clusterId: '*', namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer', state: 'Active', createdAt: '2026-12-30T02:00:00Z' }] }
    const switched: ConsoleAccessView = { ...withAll, users: withAll.users.map(item => item.key === 'oidc:op-row' ? { ...item, seeAllClusters: true } : item) }
    const api = client({ consoleAccess: vi.fn(async () => withAll), setSeeAllClusters: vi.fn(async () => ({ ...switched, changed: true })) })
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const table = await within(await panel()).findByRole('region', { name: 'Console access of oidc:op-row · Operator (Single sign-on)' })
    await waitFor(() => expect(within(table).getAllByRole('rowheader').map(cell => cell.textContent)).toEqual(['All clusters', 'prod-eu']))
    expect(within(table).getByRole('button', { name: 'Remove Console access of oidc:op-row · Operator (Single sign-on) on All clusters' })).toBeInTheDocument()
    const option = within(table).getByRole('checkbox', { name: /See all clusters/ })
    expect(option).not.toBeChecked()
    fireEvent.click(option)
    await waitFor(() => expect(fn(api, 'setSeeAllClusters')).toHaveBeenCalledWith('oidc:op-row', true))
    expect(await screen.findByRole('status')).toHaveTextContent('oidc:op-row · Operator (Single sign-on) now also sees the status of every other cluster. It gives no access to their resources.')
    expect(within(await screen.findByRole('region', { name: 'Console access of oidc:op-row · Operator (Single sign-on)' })).getByRole('checkbox', { name: /See all clusters/ })).toBeChecked()
  })

  it('shows each user\'s Cluster access read-only beside Console access, without managing it here', async () => {
    const assignment = (over: Record<string, unknown>) => ({ id: 'a', clusterId: 'cluster-local', clusterName: 'local', method: 'OIDC', identityId: 'operator', scope: 'Namespace',
      namespace: 'team-a', level: 'Viewer', serviceAccount: 'sa', owner: 'console', state: 'Applied', serviceAccountStatus: null, namespaces: [], createdBy: 'admin',
      createdAt: '2026-12-30T00:00:00Z', revision: 1, ...over })
    const native = { clusters: [], assignments: [
      assignment({}),
      assignment({ id: 'b', method: 'Local', identityId: '1', scope: 'All', namespace: null, level: 'Editor', state: 'Pending' }),
      assignment({ id: 'c', namespace: 'team-b', state: 'Revoked' }),
    ] } as never
    render(<ConsoleAccess client={client()} onSessionEnded={vi.fn()} loadClusters={async () => clusters} native={native}/>)
    const section = await panel()
    const operator = await within(section).findByRole('region', { name: 'Console access of oidc:op-row · Operator (Single sign-on)' })
    expect(operator).toHaveTextContent('Cluster access (kubeconfig), managed separately under Cluster access: Viewer in team-a on local.')
    // A Local user with Cluster access but no Console access gets a group, and no control for Cluster access.
    const admin = within(section).getByRole('region', { name: 'Console access of admin (Local)' })
    expect(admin).toHaveTextContent('admin (Local): no Console access assigned. They see no resources in the Console.')
    expect(admin).toHaveTextContent('Editor in all namespaces except protected ones on local (Pending).')
    expect(within(admin).queryByRole('button')).toBeNull()
    expect(within(section).queryByRole('region', { name: 'Console access of oidc:alice · Alice (Single sign-on)' })).toBeNull()
  })

  it('hides the Cluster access summary when Cluster access is unavailable', async () => {
    render(<ConsoleAccess client={client()} onSessionEnded={vi.fn()} loadClusters={async () => clusters} native={null}/>)
    const operator = await within(await panel()).findByRole('region', { name: 'Console access of oidc:op-row · Operator (Single sign-on)' })
    expect(operator).not.toHaveTextContent('Cluster access (kubeconfig)')
  })

  it('UAM-1 M6: lists single sign-on users and moves a subjects.json entry only when the Console reproduces it exactly', async () => {
    const reader = { key: 'oidc:reader-row', displayName: 'Reader', source: 'Federated' as const, origins: ['configuration', 'signed-in'] as Array<'configuration' | 'signed-in'>,
      enabled: true, lastSignInAt: '2026-12-30T04:00:00Z', emailVerified: true, email: 'reader@example.test', nativeIdentity: { method: 'OIDC' as const, identityId: 'reader' },
      configuration: { permissions: ['platform.read', 'clusters.read', 'evidence.read', 'visibility.all'], seesAllClusters: true, blockers: [] } }
    const admin = { key: 'config:ops-admin', displayName: 'Ops Admin', source: 'Federated' as const, origins: ['configuration'] as Array<'configuration'>, enabled: true,
      configuration: { permissions: ['platform.read', 'clusters.read', 'evidence.read', 'inventory.all'], seesAllClusters: false, blockers: [{ code: 'MORE_THAN_CONSOLE_ACCESS' as const, permissions: ['inventory.all'] }] } }
    const tied = { key: 'config:kube', displayName: 'Kube User', source: 'Federated' as const, origins: ['configuration'] as Array<'configuration'>, enabled: true,
      configuration: { permissions: ['platform.read', 'clusters.read', 'evidence.read'], seesAllClusters: false, blockers: [{ code: 'NATIVE_ACCESS' as const }, { code: 'NO_CONSOLE_ACCESS' as const }] } }
    const directory: ConsoleAccessView = { ...view, users: [...view.users, reader, admin, tied], grants: [...view.grants,
      { id: 'g-r', user: 'oidc:reader-row', displayName: 'Reader', source: 'Federated', clusterId: '*', namespaceScope: 'All', namespaces: [], level: 'Viewer', state: 'Active', createdAt: '2026-12-30T03:00:00Z' }] }
    const moved: ConsoleAccessView = { ...directory, users: directory.users.map(item => item.key === 'oidc:reader-row'
      ? { ...reader, seeAllClusters: true, configuration: { ...reader.configuration, movedAt: '2026-12-30T05:00:00Z' } } : item) }
    const api = client({ consoleAccess: vi.fn(async () => directory), moveToConsole: vi.fn(async () => ({ ...moved, moved: true })) })
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const table = await within(await panel()).findByRole('region', { name: 'Single sign-on users' })
    const rowOf = (name: string) => within(table).getByRole('rowheader', { name: new RegExp(name) }).closest('tr')!
    // Local users are not in this list; Alice (signed in, no access) is.
    expect(within(table).queryByRole('rowheader', { name: /^admin/ })).toBeNull()
    expect(rowOf('Alice')).toHaveTextContent('Signed in')
    expect(rowOf('Alice')).toHaveTextContent('None')
    expect(rowOf('Alice')).toHaveTextContent('Not listed')
    expect(rowOf('Reader')).toHaveTextContent('Verified email reader@example.test')
    expect(rowOf('Reader')).toHaveTextContent('subjects.json, signed in')
    expect(rowOf('Reader')).toHaveTextContent('All clusters')
    expect(rowOf('Ops Admin')).toHaveTextContent('Stays: it also grants inventory.all, which Console access never gives.')
    expect(rowOf('Kube User')).toHaveTextContent('Stays: Cluster access (kubeconfig) is tied to this entry; assign Console access first.')
    expect(within(rowOf('Ops Admin')).queryByRole('button')).toBeNull()
    fireEvent.click(within(rowOf('Reader')).getByRole('button', { name: 'Move oidc:reader-row · Verified email reader@example.test · Reader (Single sign-on) to Console management' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(confirm).toHaveTextContent('See all clusters is switched on for them, so nothing changes for them. Afterwards remove the entry from subjects.json.')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(fn(api, 'moveToConsole')).toHaveBeenCalledWith('oidc:reader-row'))
    expect(await screen.findByRole('status')).toHaveTextContent('oidc:reader-row · Verified email reader@example.test · Reader (Single sign-on) is now managed in the Console. Remove their entry from subjects.json')
    const updated = within(await within(await panel()).findByRole('region', { name: 'Single sign-on users' })).getByRole('rowheader', { name: /Reader/ }).closest('tr')!
    expect(updated).toHaveTextContent('Managed in the Console since')
    expect(updated).toHaveTextContent('Remove the entry from subjects.json; until then it still applies.')
  })

  it('removes a grant after confirmation', async () => {
    const api = client()
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = await panel()
    fireEvent.click(await within(section).findByRole('button', { name: 'Remove Console access of oidc:op-row · Operator (Single sign-on) on prod-eu' }))
    const dialog = within(section).getByRole('alertdialog')
    expect(dialog).toHaveTextContent('Kubeconfig access, if any, is not changed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(fn(api, 'revokeConsoleAccess')).toHaveBeenCalledWith('g-1'))
    expect(await within(section).findByText('No Console access assigned yet.')).toBeInTheDocument()
  })

  it('after a database recovery: says access is paused, keeps removal possible, and resumes only after confirmation', async () => {
    const paused = { ...view, paused: { differences: ['database' as const], recordedAt: '2026-12-30T01:00:00Z' } }
    const api = client({ consoleAccess: vi.fn(async () => paused), resumeConsoleAccess: vi.fn(async () => view) })
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = await panel()
    const banner = await within(section).findByRole('alert')
    expect(banner).toHaveTextContent('Console access is paused.')
    expect(banner).toHaveTextContent('Grants removed after that backup was taken may be listed as active again.')
    expect(within(section).getByRole('button', { name: 'Remove Console access of oidc:op-row · Operator (Single sign-on) on prod-eu' })).toBeEnabled()
    fireEvent.click(within(banner).getByRole('button', { name: 'Review complete — resume Console access' }))
    expect(banner).toHaveTextContent('Resume Console access with the 1 active grant listed below?')
    expect(fn(api, 'resumeConsoleAccess')).not.toHaveBeenCalled()
    fireEvent.click(within(banner).getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(fn(api, 'resumeConsoleAccess')).toHaveBeenCalledTimes(1))
    expect(await within(section).findByRole('status')).toHaveTextContent('Console access is active again on this database.')
    expect(within(section).queryByText('Console access is paused.', { exact: false })).not.toBeInTheDocument()
  })

  it('stays hidden on an older BFF and ends the session on 401', async () => {
    const { container } = render(<ConsoleAccess client={client({ consoleAccess: vi.fn(async () => undefined) })} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    const ended = vi.fn()
    render(<ConsoleAccess client={client({ consoleAccess: vi.fn(async () => { throw new LocalUsersError('ended', 401) }) })} onSessionEnded={ended} loadClusters={async () => clusters}/>)
    await waitFor(() => expect(ended).toHaveBeenCalled())
  })

  it('parses namespace lists', () => {
    expect(parseNamespaces(' b, a\na  ,, c ')).toEqual(['a', 'b', 'c'])
  })
})

describe('federated administrator labels', () => {
  const keys = ['oidc:aaaaaaaa-1111-4111-8111-111111111111', 'oidc:aaaaaaaa-1111-4111-8111-111111111112']
  const users: ConsoleAccessView['users'] = keys.map(key => ({
    key, displayName: 'Federated user', source: 'Federated', origins: ['signed-in'], enabled: true,
  }))
  const grants: ConsoleAccessView['grants'] = users.map((user, index) => ({
    id: `grant-${index}`, user: user.key, displayName: user.displayName, source: user.source, clusterId: 'cluster-ai',
    namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer', state: 'Active', createdAt: '2026-12-30T00:00:00Z',
  }))

  it.each([false, true])('assigns the exact directory user and removes only their grant without email (reverse=%s)', async reverse => {
    const directory = { ...view, users: reverse ? [...users].reverse() : users, grants: [] }
    const api = client({
      consoleAccess: async () => directory,
      grantConsoleAccess: vi.fn(async () => ({ ...directory, grants: reverse ? grants : [...grants].reverse(), granted: ['grant-1'] })),
      revokeConsoleAccess: vi.fn(async () => ({ ...directory, grants: [grants[0]], revoked: 'grant-1' })),
    })
    render(<ConsoleAccess client={api} onSessionEnded={vi.fn()} loadClusters={async () => clusters}/>)
    const section = within(await panel())
    fireEvent.click(await section.findByRole('button', { name: 'Assign Console access' }))
    const form = within(section.getByRole('form'))
    const label = `${keys[1]} · Federated user (Single sign-on)`
    const option = form.getByRole('option', { name: label }) as HTMLOptionElement
    fireEvent.change(form.getByRole('combobox'), { target: { value: option.value } })
    expect(form.getByText(label, { selector: 'small' })).toBeVisible()
    fireEvent.click(await form.findByRole('checkbox', { name: 'ai-lab' }))
    fireEvent.click(form.getByRole('radio', { name: /Selected namespaces/ }))
    fireEvent.change(form.getByRole('textbox'), { target: { value: 'team-a' } })
    fireEvent.click(form.getByRole('button', { name: 'Assign Console access' }))
    expect(fn(api, 'grantConsoleAccess')).toHaveBeenCalledWith({ user: keys[1], clusterIds: ['cluster-ai'],
      namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer' })
    fireEvent.click(await section.findByRole('button', { name: `Remove Console access of ${label} on ai-lab` }))
    const dialog = section.getByRole('alertdialog')
    expect(dialog).toHaveTextContent(label)
    expect(dialog).not.toHaveTextContent(keys[0])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(section.queryByRole('alertdialog')).toBeNull())
    expect(fn(api, 'revokeConsoleAccess').mock.calls).toEqual([['grant-1']])
    expect(section.getByRole('region', { name: /Console access of oidc:/ })).toHaveTextContent(keys[0])
  })
})
