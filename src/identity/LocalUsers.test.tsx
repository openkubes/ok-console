import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LocalUsers from './LocalUsers'
import SetPassword from './SetPassword'
import { LocalUsersError, type LocalUser } from './localUsersClient'

const admin: LocalUser = { id: '00000000-0000-4000-8000-000000000001', username: 'admin-one', enabled: true, administrator: true, superAdmin: true, createdAt: '2026-12-18T10:00:00Z', resetPending: false }
const bob: LocalUser = { id: '00000000-0000-4000-8000-000000000002', username: 'bob', enabled: true, administrator: false, createdAt: '2026-12-18T11:00:00Z', resetPending: true }
const issued = (user: LocalUser) => ({ user, resetCode: 'ABCD-EFGH-JKMN-PQRS-TVWX', resetExpiresAt: '2026-12-18T12:15:00Z' })
const client = (overrides = {}) => ({
  list: vi.fn(async () => [admin, bob]),
  create: vi.fn(async (username: string) => issued({ ...bob, username })),
  setRole: vi.fn(async () => ({ user: { ...bob, administrator: true } })),
  disable: vi.fn(async () => ({ user: { ...bob, enabled: false } })),
  enable: vi.fn(async () => issued(bob)),
  reset: vi.fn(async () => issued(bob)),
  changePassword: vi.fn(async () => ({ changed: true as const })),
  policy: vi.fn(async () => ({ lifetimeDays: 30 as number | null, updatedAt: '2026-12-19T10:00:00Z' })),
  setPolicy: vi.fn(async (lifetimeDays: number | null) => ({ lifetimeDays, updatedAt: '2026-12-19T11:00:00Z' })),
  ...overrides,
})

describe('OK-260 Users page', () => {
  it('lists users and keeps actions off the signed-in administrator', async () => {
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={client()}/>)
    const table = await screen.findByRole('region', { name: 'Local user accounts' })
    const [, selfRow, bobRow] = within(table).getAllByRole('row')
    expect(within(selfRow).getByText('You')).toBeInTheDocument()
    expect(within(selfRow).getByRole('combobox', { name: 'Role for admin-one' })).toBeDisabled()
    expect(within(selfRow).queryByRole('button')).toBeNull()
    expect(within(bobRow).getByText('Password setup pending')).toBeInTheDocument()
    expect(within(bobRow).getByRole('button', { name: 'Reset password' })).toBeEnabled()
  })

  it('creates a user and shows the one-time code once', async () => {
    const api = client()
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'Carol' } })
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'Administrator' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create user' }))
    expect(api.create).toHaveBeenCalledWith('carol', 'Administrator')
    const notice = await screen.findByRole('alertdialog', { name: 'Activation code for carol' })
    expect(within(notice).getByLabelText('Activation code')).toHaveTextContent('ABCD-EFGH-JKMN-PQRS-TVWX')
    expect(within(notice).getByText('This is not a password and cannot be used to sign in.')).toBeInTheDocument()
    expect(within(notice).getByRole('link')).toHaveAttribute('href', expect.stringMatching(/#\/set-password\/carol$/))
    fireEvent.click(within(notice).getByRole('button', { name: 'Done' }))
    expect(screen.queryByText('ABCD-EFGH-JKMN-PQRS-TVWX')).toBeNull()
  })

  it('requires a second click to disable and reports conflicts', async () => {
    const api = client({ disable: vi.fn(async () => { throw new LocalUsersError('The last enabled administrator cannot be disabled.', 409) }) })
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
    expect(api.disable).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disable' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The last enabled administrator cannot be disabled.')
  })

  it('changes a role from the table', async () => {
    const api = client()
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={api}/>)
    fireEvent.change(await screen.findByRole('combobox', { name: 'Role for bob' }), { target: { value: 'Administrator' } })
    expect(api.setRole).toHaveBeenCalledWith(bob.id, 'Administrator')
    expect(await screen.findByText('bob is now Administrator. Their sessions were signed out.')).toBeInTheDocument()
  })

  it('shows readers only their own password change and ends the session after a change', async () => {
    const onSessionEnded = vi.fn()
    const api = client({ list: vi.fn(async () => { throw new LocalUsersError('denied', 403) }) })
    render(<LocalUsers currentUsername="bob" onSessionEnded={onSessionEnded} client={api}/>)
    expect(await screen.findByText('User administration requires the Administrator role.')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Local user accounts' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old password value!' } })
    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'a brand new password' } })
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'a different password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The new passwords do not match.')
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'a brand new password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(onSessionEnded).toHaveBeenCalled())
    expect(api.changePassword).toHaveBeenCalledWith('old password value!', 'a brand new password')
  })

  it('ends the session when the list reports an expired session', async () => {
    const onSessionEnded = vi.fn()
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={onSessionEnded} client={client({ list: vi.fn(async () => { throw new LocalUsersError('ended', 401) }) })}/>)
    await waitFor(() => expect(onSessionEnded).toHaveBeenCalled())
  })
})

describe('OK-261 credential lifetime policy', () => {
  it('lets a Super Admin set Never expires and states that existing credentials are unchanged', async () => {
    const api = client()
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={api}/>)
    expect(await screen.findByText('30 days')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Never expires' }))
    expect(screen.getByText(/Non-expiring credentials stay valid until they are revoked/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    expect(await screen.findByText('New kubeconfigs will not expire. Existing ones keep their expiry.')).toBeInTheDocument()
    expect(api.setPolicy).toHaveBeenCalledWith(null)
    fireEvent.click(screen.getByRole('radio', { name: /Expires after/ }))
    fireEvent.change(screen.getByLabelText('Lifetime in days'), { target: { value: '0' } })
    // The browser's own min constraint blocks this too; submit directly to exercise the component check.
    fireEvent.submit(screen.getByRole('button', { name: 'Save policy' }).closest('form')!)
    expect(await screen.findByText('Enter a whole number of days between 1 and 3650.')).toBeInTheDocument()
    expect(api.setPolicy).toHaveBeenCalledTimes(1)
  })

  it('shows the policy read-only and Super Admin unavailable to a plain Administrator', async () => {
    const plain = { ...admin, superAdmin: false }
    const api = client({ list: vi.fn(async () => [plain, { ...bob, administrator: true, superAdmin: true, username: 'root' }]) })
    render(<LocalUsers currentUsername="admin-one" onSessionEnded={vi.fn()} client={api}/>)
    expect(await screen.findByText('Only a Super Admin can change this policy.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save policy' })).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Role for root' })).toBeDisabled()
    expect(within(screen.getByLabelText('Role')).queryByRole('option', { name: 'Super Admin' })).toBeNull()
  })
})

describe('OK-260 Set password', () => {
  it('pre-fills the username from the administrator link', () => {
    window.location.hash = '#/set-password/bob'
    render(<SetPassword onDone={vi.fn()} redeem={vi.fn()}/>)
    expect(screen.getByLabelText('Username')).toHaveValue('bob')
    window.location.hash = ''
  })
  it('redeems a code and confirms without revealing account details on failure', async () => {
    const redeem = vi.fn()
      .mockRejectedValueOnce(new LocalUsersError('The username or code is not valid, or the code has expired. Ask an administrator for a new code.', 401))
      .mockResolvedValueOnce(undefined)
    render(<SetPassword onDone={vi.fn()} redeem={redeem}/>)
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'Bob' } })
    fireEvent.change(screen.getByLabelText('Activation code'), { target: { value: 'abcd-efgh-jkmn-pqrs-tvwx' } })
    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'a brand new password' } })
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'a brand new password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set password' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The username or code is not valid')
    fireEvent.click(screen.getByRole('button', { name: 'Set password' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Your password is set.')
    expect(redeem).toHaveBeenLastCalledWith({ username: 'bob', code: 'abcd-efgh-jkmn-pqrs-tvwx', password: 'a brand new password' })
  })
})
