import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import type { ConsoleAuthClient } from './auth/authClient'
import type { PrototypeSession } from './auth/AuthEntry'
import { ConsoleDataError } from './data/bffAdapter'

// F-2: a failed platform observation replaces the shell, so the failure view must keep the session's own exit.
const failure = vi.hoisted(() => ({ next: undefined as Error | undefined }))
vi.mock('./data/consoleData', async (importOriginal) => {
  const original = await importOriginal<typeof import('./data/consoleData')>()
  const data = original.createConsoleData('fixture')
  return {
    ...original, consoleDataMode: 'fixture',
    consoleData: { ...data, getSnapshot: (...args: Parameters<typeof data.getSnapshot>) => failure.next ? Promise.reject(failure.next) : data.getSnapshot(...args) },
  }
})

const session: PrototypeSession = { method: 'oidc', identity: 'Tenant B Operator', source: 'provider-1', assurance: 'Federated', expiresIn: 'Until 10:00' }
const authWith = (logout: ConsoleAuthClient['logout']): ConsoleAuthClient => ({
  mode: 'oidc', restoreSession: vi.fn(async () => session), startOidc: vi.fn(), authenticateLocal: vi.fn(), logout,
})

afterEach(() => { cleanup(); failure.next = undefined; window.location.hash = '#/overview' })

describe('platform data failure view', () => {
  it('offers the signed-in session a sign-out when the observation is FORBIDDEN', async () => {
    failure.next = new ConsoleDataError('You are not authorized to view this platform.', 'FORBIDDEN', false, 'corr-1')
    const logout = vi.fn(async () => {})
    render(<App auth={authWith(logout)}/>)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Platform data is unavailable')
    expect(alert).toHaveTextContent('FORBIDDEN · Correlation ID corr-1')
    expect(within(alert).getByText('Tenant B Operator')).toBeInTheDocument()
    expect(within(alert).getByText('Federated identity')).toBeInTheDocument()
    expect(within(alert).queryByRole('button', { name: 'Retry safely' })).not.toBeInTheDocument()

    fireEvent.click(within(alert).getByRole('button', { name: /Sign out of OpenKubes Console/i }))
    await waitFor(() => expect(logout).toHaveBeenCalledOnce())
    await waitFor(() => expect(screen.queryByText('Platform data is unavailable')).not.toBeInTheDocument())
    expect(screen.queryByText('Tenant B Operator')).not.toBeInTheDocument()
  })

  it('keeps the failure view and reports a sign-out that could not be completed', async () => {
    failure.next = new ConsoleDataError('You are not authorized to view this platform.', 'FORBIDDEN', false, 'corr-2')
    const logout = vi.fn(async () => { throw new Error('network') })
    render(<App auth={authWith(logout)}/>)

    const alert = await screen.findByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { name: /Sign out of OpenKubes Console/i }))
    expect(await within(alert).findByText('Sign-out could not be completed safely.')).toBeInTheDocument()
    expect(alert).toHaveTextContent('Platform data is unavailable')
  })

  it('keeps Retry next to the sign-out for a retryable failure', async () => {
    failure.next = new ConsoleDataError('The platform source is unavailable.', 'SOURCE_UNAVAILABLE', true, 'corr-3')
    render(<App auth={authWith(vi.fn(async () => {}))}/>)

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('button', { name: 'Retry safely' })).toBeInTheDocument()
    expect(within(alert).getByRole('button', { name: /Sign out of OpenKubes Console/i })).toBeInTheDocument()
  })
})
