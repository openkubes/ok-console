import { useState, type FormEvent } from 'react'
import { LocalUsersError, redeemResetCode } from './localUsersClient'
import './localUsers.css'

// OK-260: public page for redeeming a single-use code. The code and password stay in memory only.
export default function SetPassword({ onDone, redeem = redeemResetCode }: { onDone: () => void, redeem?: typeof redeemResetCode }) {
  // #/set-password/<username> pre-fills the username from the administrator's link.
  const [username, setUsername] = useState(() => { try { return decodeURIComponent(window.location.hash.split('/')[2] ?? '') } catch { return '' } })
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(undefined)
    if (password.length < 15) return setError('Use a password of at least 15 characters.')
    if (password !== confirm) return setError('The passwords do not match.')
    setBusy(true)
    try {
      await redeem({ username: username.trim().toLowerCase(), code, password })
      setCode(''); setPassword(''); setConfirm('')
      setDone(true)
    } catch (failure) {
      setError(failure instanceof LocalUsersError ? failure.message : 'Setting the password is temporarily unavailable. Try again.')
    } finally { setBusy(false) }
  }

  return <main className="auth-shell local-users-set-password">
    <section className="auth-panel" aria-labelledby="set-password-title">
      <div className="auth-card">
        <div className="auth-heading"><span className="auth-kicker">Local account</span><h1 id="set-password-title">Set your password</h1>
          <p>Enter the activation code from your administrator and choose your password. The code is not a password: it works once, only here, and expires 15 minutes after it was issued.</p></div>
        {done ? <>
          <p role="status">Your password is set. Sign in with your new password.</p>
          <button className="auth-primary" type="button" onClick={onDone}>Go to sign-in</button>
        </> : <form className="auth-local-form" onSubmit={submit}>
          <label><span>Username</span><input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} required/></label>
          <label><span>Activation code</span><input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={32} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" required/></label>
          <label><span>New password (15+ characters)</span><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={15} maxLength={256} required/></label>
          <label><span>Confirm new password</span><input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" maxLength={256} required/></label>
          {error && <div className="auth-error" role="alert">{error}</div>}
          <button className="auth-primary" type="submit" disabled={busy}>{busy ? 'Setting password…' : 'Set password'}</button>
          <button className="auth-text-button" type="button" onClick={onDone}>Back to sign-in</button>
        </form>}
      </div>
    </section>
  </main>
}
