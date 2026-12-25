import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LocalUsers from './LocalUsers'
import { LocalUsersError, type AccessAssignment, type AssignmentList, type Directory, type LocalUser } from './localUsersClient'

// ADR-046 amendment (GitOps optional, I2a): the Super Admin "Cluster access" panel on the Users page.
const root: LocalUser = { id: '00000000-0000-4000-8000-000000000001', username: 'root', enabled: true, administrator: true, superAdmin: true, resetPending: false }
const dev: LocalUser = { id: '00000000-0000-4000-8000-000000000002', username: 'dev-one', enabled: true, administrator: false, resetPending: false }
const off: LocalUser = { id: '00000000-0000-4000-8000-000000000003', username: 'gone', enabled: false, administrator: false, resetPending: false }
const directory: Directory = { localAccounts: [], federated: [{ identityId: 'own-id', displayName: 'Own Operator', providerId: 'kc', permissions: [], kubernetesAccounts: [] }] }
const applied: AccessAssignment = { id: 'a-1', clusterId: 'cluster-native', clusterName: 'native', method: 'Local', identityId: dev.id, namespace: 'demo', preset: 'Viewer',
  serviceAccount: 'ok-dev-000000000001', owner: 'console', state: 'Applied', targetStatus: { serviceAccount: 'Created', roleBinding: 'Created' }, createdBy: root.id,
  createdAt: '2026-12-25T10:00:00Z', revision: 2 }
const ready: AssignmentList = { assignments: [applied, { ...applied, id: 'a-0', state: 'Revoked', revokedAt: '2026-12-25T09:00:00Z' }],
  clusters: [{ clusterId: 'cluster-native', clusterName: 'native', writer: 'Ready', namespaces: ['demo'], presets: ['Viewer'] }] }
const client = (overrides = {}) => ({
  list: vi.fn(async () => [root, dev, off]),
  directory: vi.fn(async () => directory),
  policy: vi.fn(async () => ({ lifetimeDays: 30 as number | null, updatedAt: '2026-12-19T10:00:00Z' })),
  assignments: vi.fn(async (): Promise<AssignmentList | undefined> => ready),
  assign: vi.fn(async () => ({ assignment: applied, applied: true })),
  revokeAssignment: vi.fn(async () => ({ assignment: { ...applied, state: 'Revoked' as const }, revoked: true })),
  ...overrides,
}) as never

describe('Cluster access (Super Admin)', () => {
  it('lists active assignments with state and assigns the Viewer preset to an enabled user', async () => {
    const api = client()
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    const panel = (await screen.findByRole('heading', { name: 'Cluster access' })).closest('section')!
    const table = within(panel).getByRole('region', { name: 'Console-owned cluster access' })
    expect(within(table).getAllByRole('row')).toHaveLength(2)
    expect(within(table).getByText('Applied')).toBeInTheDocument()
    expect(within(panel).getByText('1 revoked assignment is kept for audit.')).toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: 'Assign access' }))
    const form = within(panel).getByRole('form', { name: 'Assign cluster access' })
    const user = within(form).getByRole('combobox', { name: 'User' })
    // Disabled accounts cannot be assigned; federated identities are offered by Console identity ID.
    expect(within(user).getAllByRole('option').map(option => option.textContent)).toEqual(['Choose a user…', 'root (Local)', 'dev-one (Local)', 'Own Operator (kc)'])
    fireEvent.change(user, { target: { value: `Local:${dev.id}` } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Namespace' }), { target: { value: 'demo' } })
    expect(within(form).getByRole('combobox', { name: 'Preset' })).toBeDisabled()
    fireEvent.click(within(form).getByRole('button', { name: 'Assign access' }))
    await waitFor(() => expect((api as { assign: ReturnType<typeof vi.fn> }).assign).toHaveBeenCalledWith({ method: 'Local', identityId: dev.id, clusterId: 'cluster-native', namespace: 'demo', preset: 'Viewer' }))
    expect(await within(panel).findByRole('status')).toHaveTextContent('dev-one (Local) can now view demo on native.')
  })

  it('revokes after confirmation and reports only an observed revocation', async () => {
    const api = client({ revokeAssignment: vi.fn(async () => ({ assignment: { ...applied, targetStatus: { roleBinding: 'Present', serviceAccount: 'Absent' } }, revoked: false })) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke access of dev-one (Local) on native' }))
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke access' }))
    expect(await screen.findByText(/Revocation is not confirmed yet: RoleBinding Present, ServiceAccount Absent/)).toBeInTheDocument()
  })

  it('is read-only without a writer and shows the declarative-conflict reason', async () => {
    const readOnly = client({ assignments: vi.fn(async () => ({ ...ready, clusters: [{ ...ready.clusters[0], writer: 'NotConfigured', namespaces: [] }] })) })
    const { unmount } = render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={readOnly}/>)
    expect(await screen.findByRole('note')).toHaveTextContent('Read-only: no cluster has a Console writer configured.')
    expect(screen.queryByRole('button', { name: 'Assign access' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Revoke access of/ })).toBeNull()
    unmount()

    const conflict = client({ assign: vi.fn(async () => { throw new LocalUsersError('This user already has access to this cluster through the declarative (file/GitOps) mapping, which takes precedence. Change it there.', 409, 'FILE_OWNED') }) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={conflict}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Assign access' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'User' }), { target: { value: `Local:${dev.id}` } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: 'cluster-native' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'demo' } })
    fireEvent.click(within(screen.getByRole('form', { name: 'Assign cluster access' })).getByRole('button', { name: 'Assign access' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('declarative (file/GitOps) mapping, which takes precedence')
  })

  it('is not shown to an Administrator who is not a Super Admin', async () => {
    const api = client({ list: vi.fn(async () => [{ ...root, superAdmin: false }, dev]) })
    render(<LocalUsers currentUsername="root" onSessionEnded={vi.fn()} client={api}/>)
    await screen.findByRole('region', { name: 'Local user accounts' })
    expect(screen.queryByRole('heading', { name: 'Cluster access' })).toBeNull()
    expect((api as { assignments: ReturnType<typeof vi.fn> }).assignments).not.toHaveBeenCalled()
  })
})
