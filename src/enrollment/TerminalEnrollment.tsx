import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'

const token = /^[A-Za-z0-9_-]{43}$/
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export const terminalEnrollmentHash = '#/terminal-enrollment?'

export function TerminalEnrollment({ hash }: { hash: string }) {
  const started = useRef(false)
  const [message, setMessage] = useState('Authorizing the read-only cluster connection…')

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(hash.slice(terminalEnrollmentHash.length))
    const intent = params.get('intent') ?? ''
    const clusterUid = params.get('clusterUid') ?? ''
    const peer = params.get('peer') ?? ''
    const challenge = params.get('challenge') ?? ''
    const state = params.get('state') ?? ''
    const redirect = params.get('redirect') ?? ''
    const csrf = csrfToken(document.cookie)
    const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/callback$/.exec(redirect)?.[1]
    if (!csrf || !uid.test(intent) || !uid.test(clusterUid) || !token.test(challenge) || !token.test(state) ||
        !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(peer) || !port || Number(port) < 1024 || Number(port) > 65535) {
      setMessage('Open the Console in this browser and rerun the install command from your terminal.')
      return
    }
    void (async () => {
      try {
        const response = await fetch('/api/console/v0/enrollment/terminal-grant', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({ intent, clusterUid, peer, challenge }), signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) throw new Error('Authorization refused')
        const { code } = await response.json() as { code?: string }
        if (!code || !token.test(code)) throw new Error('Invalid authorization')
        window.location.replace(`${redirect}?${new URLSearchParams({ code, state })}`)
      } catch {
        setMessage('The Console could not authorize this install command. Check this browser session and the enrollment expiry.')
      }
    })()
  }, [hash])

  return <main className="loading"><h1>Connect to OpenKubes</h1><p role="status">{message}</p></main>
}
