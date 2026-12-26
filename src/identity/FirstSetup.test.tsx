import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import FirstSetup, { SETUP_COMMAND } from './FirstSetup'
import { completeSetup, LocalUsersError, setupRequired } from './localUsersClient'

afterEach(cleanup)

const fill = (code: string, username: string, password: string, confirm = password) => {
  fireEvent.change(screen.getByLabelText('Setup code'), { target: { value: code } })
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: username } })
  fireEvent.change(screen.getByLabelText('Password (15+ characters)'), { target: { value: password } })
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirm } })
  fireEvent.click(screen.getByRole('button', { name: 'Create Super Admin' }))
}

describe('First-time setup (founder D3)', () => {
  it('shows the setup-code command and creates the first Super Admin once', async () => {
    const complete = vi.fn(async () => {})
    const onDone = vi.fn()
    render(<FirstSetup complete={complete} onDone={onDone}/>)
    expect(screen.getByText(SETUP_COMMAND)).toBeInTheDocument()
    fill('abcd-efgh-jkmn-pqrs-tvwx', ' First-Admin ', 'a long enough password')
    expect(await screen.findByRole('status')).toHaveTextContent('The Super Admin first-admin is ready.')
    expect(complete).toHaveBeenCalledWith({ code: 'abcd-efgh-jkmn-pqrs-tvwx', username: 'first-admin', password: 'a long enough password' })
    fireEvent.click(screen.getByRole('button', { name: 'Go to sign-in' }))
    expect(onDone).toHaveBeenCalledWith('first-admin')
  })

  it('checks the password locally and explains a rejected code, clearing the passwords', async () => {
    const complete = vi.fn(async () => { throw new LocalUsersError('The setup code is not valid or has expired. Create a new one and try again.', 401) })
    render(<FirstSetup complete={complete} onDone={() => {}}/>)
    fill('CODE', 'admin', 'too short')
    expect(screen.getByRole('alert')).toHaveTextContent('at least 15 characters')
    fill('CODE', 'admin', 'a long enough password', 'a different long password')
    expect(screen.getByRole('alert')).toHaveTextContent('do not match')
    expect(complete).not.toHaveBeenCalled()
    fill('CODE', 'admin', 'a long enough password')
    expect(await screen.findByText(/setup code is not valid or has expired/)).toBeInTheDocument()
    expect(screen.getByLabelText('Password (15+ characters)')).toHaveValue('')
  })

  it('asks the server whether setup is required and maps its answers', async () => {
    expect(await setupRequired(vi.fn(async () => new Response(JSON.stringify({ setupRequired: true }), { status: 200 })))).toBe(true)
    expect(await setupRequired(vi.fn(async () => new Response(JSON.stringify({ setupRequired: false }), { status: 200 })))).toBe(false)
    expect(await setupRequired(vi.fn(async () => new Response(null, { status: 503 })))).toBe(false)
    expect(await setupRequired(vi.fn(async () => { throw new Error('offline') }))).toBe(false)
    const post = vi.fn(async () => new Response(null, { status: 409 }))
    await expect(completeSetup({ code: 'c', username: 'u', password: 'p' }, post)).rejects.toThrow('already set up')
    expect(post).toHaveBeenCalledWith('/api/console/v0/local-identity/setup', expect.objectContaining({ method: 'POST' }))
  })
})
