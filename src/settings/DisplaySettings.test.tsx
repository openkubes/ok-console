import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DisplaySettings } from './DisplaySettings'
import { publishVirtualMachinesVisible, virtualMachinesVisible } from '../platformSettings'

vi.mock('../auth/authClient', () => ({ csrfToken: () => 'c'.repeat(43) }))

// Settings → Display (v1.2.4 WP02): the view never decides authorization; it shows what the server returns and sends
// one change with the password and a fresh code. Server-side refusals are tested in bff/platformSettings.test.ts.
const settings = (overrides = {}) => ({ showVirtualMachines: false, revision: null, updatedAt: null, updatedBy: null,
  canManage: true, reauthentication: 'local-totp', ...overrides })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); publishVirtualMachinesVisible(false) })
const serve = (get: object, put?: (body: Record<string, unknown>) => Response) => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'PUT'
    ? put!(JSON.parse(String(init.body)))
    : new Response(JSON.stringify({ data: get }), { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('Settings → Display', () => {
  it('shows the default as never changed and lets a reader see it without changing it', async () => {
    serve(settings({ canManage: false, reauthentication: null }))
    render(<DisplaySettings/>)
    const toggle = await screen.findByRole('switch', { name: /Show Virtual Machines/ })
    expect(toggle).not.toBeChecked()
    expect(toggle).toBeDisabled()
    expect(screen.getByText('Never changed: off by default, also after an upgrade.')).toBeInTheDocument()
    expect(screen.getByText(/Only a Super Admin signed in with an authenticator code/)).toBeInTheDocument()
  })

  it('tells a federated Super Admin to use a Local Super Admin', async () => {
    serve(settings({ reauthentication: 'oidc-unavailable' }))
    render(<DisplaySettings/>)
    expect(await screen.findByRole('switch', { name: /Show Virtual Machines/ })).toBeDisabled()
    expect(screen.getByText(/Federated Super Admins cannot change this setting yet/)).toBeInTheDocument()
  })

  it('sends one change with the password and a fresh code, clears them, and applies the new value', async () => {
    const fetch = serve(settings(), body => {
      expect(body).toEqual({ revision: null, showVirtualMachines: true, password: 'secret', code: '123456' })
      return new Response(JSON.stringify({ data: settings({ showVirtualMachines: true, revision: 'r1', updatedAt: '2026-12-27T12:00:00Z', updatedBy: 'root' }) }), { status: 200 })
    })
    render(<DisplaySettings/>)
    fireEvent.click(await screen.findByRole('switch', { name: /Show Virtual Machines/ }))
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'secret' } })
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '12a3456' } })
    fireEvent.click(save)
    await waitFor(() => expect(virtualMachinesVisible()).toBe(true))
    const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!
    expect(put[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'c'.repeat(43), 'Content-Type': 'application/json' })
  })

  it('explains MFA_REQUIRED and a concurrent change without applying anything', async () => {
    let answer = new Response(JSON.stringify({ error: { code: 'MFA_REQUIRED' } }), { status: 403 })
    serve(settings(), () => answer)
    render(<DisplaySettings/>)
    const change = async () => {
      fireEvent.click(await screen.findByRole('switch', { name: /Show Virtual Machines/ }))
      fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'secret' } })
      fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    }
    await change()
    expect(await screen.findByRole('alert')).toHaveTextContent(/needs a Super Admin session signed in with an authenticator code/)
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('')
    answer = new Response(JSON.stringify({ error: { code: 'PLATFORM_SETTINGS_CHANGED' } }), { status: 409 })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'secret' } })
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '654321' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Someone changed this setting meanwhile/)).toBeInTheDocument()
    expect(virtualMachinesVisible()).toBe(false)
  })

  it('stays off when the setting cannot be read', async () => {
    publishVirtualMachinesVisible(true)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
    render(<DisplaySettings/>)
    expect(await screen.findByText('Display settings are unavailable')).toBeInTheDocument()
    expect(virtualMachinesVisible()).toBe(false)
  })
})
