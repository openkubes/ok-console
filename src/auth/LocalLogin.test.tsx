import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AuthEntry from './AuthEntry'
import { MfaEnrolmentRequiredError } from './authClient'

describe('ordinary ok-local login', () => {
  it('uses password and authenticator code without an exceptional-access reason', async () => {
    const authenticated = vi.fn()
    const login = vi.fn(async () => ({method:'local' as const,identity:'reader',source:'Local account',assurance:'Password',expiresIn:'15 minutes'}))
    render(<AuthEntry authMode="local" onAuthenticated={authenticated} onAuthenticateLocal={login}/>)
    expect(screen.queryByLabelText('Operational reason')).not.toBeInTheDocument()
    expect(screen.getByText(/an authenticator code \(TOTP\) when your organization requires one/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Username'),{target:{value:'reader'}})
    fireEvent.change(screen.getByLabelText('Password'),{target:{value:'disposable-example-password'}})
    fireEvent.change(screen.getByLabelText('Authenticator code'),{target:{value:'12 34-56'}})
    fireEvent.click(screen.getByRole('button',{name:'Sign in'}))
    await waitFor(()=>expect(authenticated).toHaveBeenCalledOnce())
    expect(login).toHaveBeenCalledWith({username:'reader',password:'disposable-example-password',reason:'',code:'123456'})
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('')
  })
  it('requests authenticator set-up only through the explicit action', async () => {
    const login = vi.fn(async () => { throw new MfaEnrolmentRequiredError() })
    render(<AuthEntry authMode="local" onAuthenticated={vi.fn()} onAuthenticateLocal={login}/>)
    fireEvent.change(screen.getByLabelText('Username'),{target:{value:'reader'}})
    fireEvent.change(screen.getByLabelText('Password'),{target:{value:'disposable-example-password'}})
    fireEvent.click(screen.getByRole('button',{name:'No authenticator yet? Sign in and set one up'}))
    await waitFor(()=>expect(login).toHaveBeenCalledWith({username:'reader',password:'disposable-example-password',reason:'',enrolMfa:true}))
    expect(await screen.findByRole('heading',{name:'Set up an authenticator'})).toBeInTheDocument()
  })
  it('keeps plain sign-in free of the set-up request and hides the action once a code is entered', async () => {
    const login = vi.fn(async () => ({method:'local' as const,identity:'reader',source:'Local account',assurance:'Password',expiresIn:'15 minutes'}))
    render(<AuthEntry authMode="local" onAuthenticated={vi.fn()} onAuthenticateLocal={login}/>)
    const action = screen.getByRole('button',{name:'No authenticator yet? Sign in and set one up'})
    expect(action).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Username'),{target:{value:'reader'}})
    fireEvent.change(screen.getByLabelText('Password'),{target:{value:'disposable-example-password'}})
    fireEvent.click(screen.getByRole('button',{name:'Sign in'}))
    await waitFor(()=>expect(login).toHaveBeenCalledWith({username:'reader',password:'disposable-example-password',reason:''}))
    fireEvent.change(screen.getByLabelText('Authenticator code'),{target:{value:'123456'}})
    expect(screen.queryByRole('button',{name:/No authenticator yet/})).toBeNull()
  })
  it('clears entered credentials and shows a generic failure', async () => {
    render(<AuthEntry authMode="local" onAuthenticated={vi.fn()} onAuthenticateLocal={async()=>{throw new Error('internal credential detail')}}/>)
    fireEvent.change(screen.getByLabelText('Username'),{target:{value:'reader'}})
    fireEvent.change(screen.getByLabelText('Password'),{target:{value:'disposable-example-password'}})
    fireEvent.click(screen.getByRole('button',{name:'Sign in'}))
    await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('Local sign-in could not be completed.'))
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(screen.queryByText('internal credential detail')).not.toBeInTheDocument()
  })
  it('switches to forced authenticator enrolment and returns to sign-in after confirmation', async () => {
    const fetcher = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('mfa-enrol')
      ? { secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/OpenKubes%20Console%3Areader?secret=JBSWY3DPEHPK3PXP', issuer: 'OpenKubes Console', account: 'reader' }
      : { enrolled: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    try {
      render(<AuthEntry authMode="local" onAuthenticated={vi.fn()} onAuthenticateLocal={async()=>{throw new MfaEnrolmentRequiredError()}}/>)
      fireEvent.change(screen.getByLabelText('Username'),{target:{value:'reader'}})
      fireEvent.change(screen.getByLabelText('Password'),{target:{value:'disposable-example-password'}})
      fireEvent.click(screen.getByRole('button',{name:'Sign in'}))
      fireEvent.click(await screen.findByRole('button',{name:'Show authenticator secret'}))
      expect(await screen.findByLabelText('Setup key')).toHaveValue('JBSWY3DPEHPK3PXP')
      expect(screen.getByLabelText('Authenticator URI')).toHaveValue('otpauth://totp/OpenKubes%20Console%3Areader?secret=JBSWY3DPEHPK3PXP')
      // The QR code is drawn locally next to the manual fallback; enrolment makes no request beyond enrol and confirm.
      expect(screen.getByRole('img', { name: 'QR code to add reader to an authenticator app' })).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Authenticator code'),{target:{value:'654321'}})
      fireEvent.click(screen.getByRole('button',{name:'Confirm authenticator'}))
      expect(await screen.findByRole('status')).toHaveTextContent('Authenticator enrolled')
      expect(screen.queryByLabelText('Setup key')).not.toBeInTheDocument()
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/console/v0/local-identity/mfa-enrol','/api/console/v0/local-identity/mfa-confirm'])
      expect(JSON.parse(String((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({code:'654321'})
    } finally { vi.unstubAllGlobals() }
  })
})
