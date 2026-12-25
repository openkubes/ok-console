import { useState, type FormEvent } from 'react'
import { completeSetup, LocalUsersError } from './localUsersClient'
import './localUsers.css'

// Founder D3: browser first-time setup after a fresh installation. The single-use setup code comes from the
// installer's own cluster access; the code and password stay in memory only. The same one-time initialize as the
// terminal bootstrap-admin and the Helm existingSecret creates the first Super Admin.
export const SETUP_COMMAND = 'kubectl -n <namespace> exec deploy/<release>-console -- /nodejs/bin/node bff/cli/setupCode.mjs'

export default function FirstSetup({ onDone, complete = completeSetup }: { onDone: (username: string) => void, complete?: typeof completeSetup }) {
  const [code, setCode] = useState('')
  const [username, setUsername] = useState('')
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
      await complete({ code, username: username.trim().toLowerCase(), password })
      setCode(''); setPassword(''); setConfirm('')
      setDone(true)
    } catch (failure) {
      setPassword(''); setConfirm('')
      setError(failure instanceof LocalUsersError ? failure.message : 'Setup is temporarily unavailable. Try again.')
    } finally { setBusy(false) }
  }

  return <main className="auth-shell local-users-set-password">
    <section className="auth-panel" aria-labelledby="first-setup-title">
      <div className="auth-card">
        <div className="auth-heading"><span className="auth-kicker">First-time setup</span><h1 id="first-setup-title">Create the first Super Admin</h1>
          <p>This installation has no administrator yet. Get a setup code with your cluster access. It works once and expires after 15 minutes:</p>
          <pre className="first-setup-command"><code>{SETUP_COMMAND}</code></pre></div>
        {done ? <>
          <p role="status">The Super Admin <strong>{username.trim().toLowerCase()}</strong> is ready. Sign in with the new password.</p>
          <button className="auth-primary" type="button" onClick={() => onDone(username.trim().toLowerCase())}>Go to sign-in</button>
        </> : <form className="auth-local-form" onSubmit={submit}>
          <label><span>Setup code</span><input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={32} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" required/></label>
          <label><span>Username</span><input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} required/></label>
          <label><span>Password (15+ characters)</span><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={15} maxLength={256} required/></label>
          <label><span>Confirm password</span><input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" maxLength={256} required/></label>
          {error && <div className="auth-error" role="alert">{error}</div>}
          <button className="auth-primary" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create Super Admin'}</button>
        </form>}
      </div>
    </section>
  </main>
}
