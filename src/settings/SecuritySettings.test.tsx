import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SecuritySettings, type SecurityPolicy } from './SecuritySettings'
import { Settings } from './Settings'
import source from './SecuritySettings.tsx?raw'

vi.mock('../auth/authClient', () => ({ csrfToken: () => 'c'.repeat(43) }))

const policy = (overrides: Partial<SecurityPolicy> = {}): SecurityPolicy => ({
  management: 'console', deploymentProfile: 'isolated-local', localEnabled: true, localTotp: 'required', oidcEnabled: false, requiredAmr: [],
  idleMinutes: 60, maximumMinutes: 480, revision: 'rev-0123456789abcdef', editable: true, reauthentication: 'local-totp',
  limits: { maximumIdleMinutes: 120, maximumLifetimeMinutes: 720, minimumLocalTotp: 'required' }, ...overrides,
})
let fetcher: ReturnType<typeof vi.fn>
const answer = (status: number, body?: object) => new Response(body ? JSON.stringify(body) : null, { status })
function serve(get: Response, write?: Response) {
  fetcher = vi.fn(async (_path: string, init?: RequestInit) => init?.method ? write ?? answer(500) : get)
  vi.stubGlobal('fetch', fetcher)
}
beforeEach(() => window.history.replaceState({}, '', '#/settings/security'))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/') })

describe('Settings → Security', () => {
  it('is a Settings section selected by the hash, next to OK AI', async () => {
    serve(answer(404))
    render(<Settings/>)
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getByRole('link', { name: /Security/ })).toHaveAttribute('aria-current', 'page')
    expect(await screen.findByText('No Security policy is configured for this installation')).toBeInTheDocument()
    expect(fetcher).toHaveBeenCalledWith('/api/console/v0/settings/security', expect.objectContaining({ cache: 'no-store' }))
  })

  it('shows a deployment-managed policy read-only, with no editors', async () => {
    serve(answer(200, { data: policy({ management: 'deployment', editable: false, deploymentProfile: 'production', oidcEnabled: true, requiredAmr: ['otp', 'pwd'] }) }))
    render(<SecuritySettings/>)
    const facts = await screen.findByLabelText('Effective policy')
    expect(facts).toHaveTextContent('Deployment (Helm or GitOps)')
    expect(facts).toHaveTextContent('Production')
    expect(facts).toHaveTextContent('Requires One-time code + Password')
    expect(facts).toHaveTextContent('1 h')
    expect(facts).toHaveTextContent('8 h')
    expect(screen.getByText('Managed by deployment')).toBeInTheDocument()
    expect(screen.queryByRole('form')).toBeNull()
    expect(screen.queryByRole('spinbutton')).toBeNull()
    expect(screen.queryByLabelText('Current password')).toBeNull()
  })

  it('denies non-admins and reports an unavailable policy without changing anything', async () => {
    serve(answer(403))
    render(<SecuritySettings/>)
    expect(await screen.findByText('Access denied')).toBeInTheDocument()
    cleanup()
    serve(answer(200, { data: { management: 'console' } }))
    render(<SecuritySettings/>)
    expect(await screen.findByText('Security settings are unavailable')).toBeInTheDocument()
  })

  it('validates the draft against the deployment limits and keeps the TOTP floor', async () => {
    serve(answer(200, { data: policy() }))
    render(<SecuritySettings/>)
    const idle = await screen.findByRole('spinbutton', { name: /Idle timeout/ })
    expect(screen.getByRole('combobox', { name: /TOTP for Local users/ })).toBeDisabled()
    fireEvent.change(idle, { target: { value: '121' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Idle timeout must be 1 to 120 minutes.')
    fireEvent.change(idle, { target: { value: '90' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: /Maximum session/ }), { target: { value: '60' } })
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be longer than the maximum session')
    expect(screen.getByRole('button', { name: 'Save and sign everyone out' })).toBeDisabled()
  })

  it('saves a Local change once with fresh password and code, clears them and requires sign-in', async () => {
    serve(answer(200, { data: policy() }), answer(200, { data: { ...policy(), editable: false, signInRequired: true } }))
    const endSession = vi.fn()
    render(<SecuritySettings endSession={endSession}/>)
    fireEvent.change(await screen.findByRole('spinbutton', { name: /Idle timeout/ }), { target: { value: '30' } })
    expect(screen.getByText(/Saving signs everyone out\./)).toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save and sign everyone out' })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pass phrase' } })
    fireEvent.change(screen.getByLabelText(/Authenticator code/), { target: { value: '12a3456' } })
    fireEvent.click(save)
    expect(await screen.findByText(/Every session has ended, including this one\./)).toBeInTheDocument()
    const [path, init] = fetcher.mock.calls.find(([, options]) => options?.method)!
    expect(path).toBe('/api/console/v0/settings/security')
    expect(init.method).toBe('PUT')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('c'.repeat(43))
    expect(JSON.parse(init.body)).toEqual({ revision: 'rev-0123456789abcdef', localTotp: 'required', idleMinutes: 30, maximumMinutes: 480,
      password: 'pass phrase', code: '123456' })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }))
    expect(endSession).toHaveBeenCalledOnce()
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('pass phrase')
  })

  it('offers TOTP Disabled or Required, and lets a password-only Super Admin turn TOTP back on with the password alone', async () => {
    const disabled = policy({ localTotp: 'disabled', limits: { maximumIdleMinutes: 120, maximumLifetimeMinutes: 720, minimumLocalTotp: 'disabled' } })
    serve(answer(200, { data: disabled }), answer(200, { data: { ...disabled, signInRequired: true } }))
    render(<SecuritySettings/>)
    const totp = await screen.findByRole('combobox', { name: /TOTP for Local users/ })
    expect([...(totp as HTMLSelectElement).options].map(option => option.text)).toEqual(['TOTP Required', 'TOTP Disabled'])
    expect(screen.getByText(/TOTP Disabled: password only/)).toBeInTheDocument()
    fireEvent.change(totp, { target: { value: 'required' } })
    expect(screen.getByText(/sets up an authenticator and enters a code at each sign-in/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Authenticator code \(optional\)/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pass phrase' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign everyone out' }))
    expect(await screen.findByText(/Every session has ended/)).toBeInTheDocument()
    const [, init] = fetcher.mock.calls.find(([, options]) => options?.method)!
    expect(JSON.parse(init.body)).toEqual({ revision: 'rev-0123456789abcdef', localTotp: 'required', idleMinutes: 60, maximumMinutes: 480,
      password: 'pass phrase' })
  })

  it('requires a fresh code to disable TOTP or lengthen sessions', async () => {
    serve(answer(200, { data: policy({ limits: { maximumIdleMinutes: 120, maximumLifetimeMinutes: 720, minimumLocalTotp: 'disabled' } }) }))
    render(<SecuritySettings/>)
    fireEvent.change(await screen.findByRole('combobox', { name: /TOTP for Local users/ }), { target: { value: 'disabled' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pass phrase' } })
    const save = screen.getByRole('button', { name: 'Save and sign everyone out' })
    expect(save).toBeDisabled()
    expect(screen.getByText('Relaxing the policy needs a new code from your authenticator.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^Authenticator code/), { target: { value: '123456' } })
    expect(save).toBeEnabled()
  })

  it('explains a rejected Local change and clears the proof for a new attempt', async () => {
    serve(answer(200, { data: policy() }), answer(409))
    render(<SecuritySettings/>)
    fireEvent.change(await screen.findByRole('spinbutton', { name: /Idle timeout/ }), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pass phrase' } })
    fireEvent.change(screen.getByLabelText(/Authenticator code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign everyone out' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone changed the Security settings meanwhile.')
    expect(screen.getByLabelText('Current password')).toHaveValue('')
    expect(screen.getByLabelText(/Authenticator code/)).toHaveValue('')
  })

  it('starts OIDC reauthentication with only the draft and follows only a safe authorization URL', async () => {
    const assign = vi.fn()
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, hash: '#/settings/security', assign })
    const oidc = policy({ localEnabled: false, oidcEnabled: true, requiredAmr: ['otp', 'pwd'], reauthentication: 'oidc' })
    serve(answer(200, { data: oidc }), answer(200, { data: { authorizationUrl: 'https://idp.example.test/auth?state=x' } }))
    render(<SecuritySettings/>)
    fireEvent.change(await screen.findByRole('spinbutton', { name: /Maximum session/ }), { target: { value: '240' } })
    expect(screen.queryByLabelText('Current password')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue to sign-in' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example.test/auth?state=x'))
    const [path, init] = fetcher.mock.calls.find(([, options]) => options?.method)!
    expect(path).toBe('/api/console/v0/auth/oidc/reauth/security')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ revision: 'rev-0123456789abcdef', localTotp: 'required', idleMinutes: 60, maximumMinutes: 240 })
    cleanup()
    assign.mockClear()
    serve(answer(200, { data: oidc }), answer(200, { data: { authorizationUrl: 'javascript:alert(1)' } }))
    render(<SecuritySettings/>)
    fireEvent.change(await screen.findByRole('spinbutton', { name: /Maximum session/ }), { target: { value: '240' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue to sign-in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('identity provider address was not accepted')
    expect(assign).not.toHaveBeenCalled()
  })

  it('stores nothing in the browser', () => {
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie\s*=|dangerouslySetInnerHTML/)
  })
})
