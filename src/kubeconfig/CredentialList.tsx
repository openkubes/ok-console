import type { KubeconfigCredential } from '../identity/localUsersClient'
import { credentialName } from './credentialName'

const formatTime = (value?: string | null) => value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'
const STATE_CLASS: Record<KubeconfigCredential['state'], string> = {
  Active: 'status-ready', Expired: 'status-unknown', Revoked: 'status-failed', Replaced: 'status-unknown', Inactive: 'status-unknown',
  Pending: 'status-unknown', RevocationPending: 'status-unknown', CleanupRequired: 'status-failed',
}

const STATE_LABEL: Partial<Record<KubeconfigCredential['state'], string>> = {
  RevocationPending: 'Revocation pending', CleanupRequired: 'Administrator cleanup required',
}

/**
 * OK-214 S1: kubeconfig credential metadata with a per-credential Revoke. Revoking one credential leaves the others valid.
 * Inactive means the credential belongs to an earlier access profile and is denied at use.
 */
export function CredentialList({ credentials, owner, onRevoke, busy }: {
  credentials: KubeconfigCredential[], owner: string, onRevoke?: (credential: KubeconfigCredential) => void, busy?: string,
}) {
  if (!credentials.length) return <p>No kubeconfig credentials have been issued{owner ? ` to ${owner}` : ''}.</p>
  return <div className="local-users-table" role="region" aria-label={`Kubeconfig credentials${owner ? ` of ${owner}` : ''}`} tabIndex={0}><table>
    <thead><tr><th scope="col">Credential</th><th scope="col">Issued</th><th scope="col">Expires</th><th scope="col">Last used</th><th scope="col">State</th>
      {onRevoke && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
    <tbody>{credentials.map(credential => <tr key={credential.grantId}>
      <th scope="row"><span title={`Grant ${credential.grantId}`}>{credentialName(credential)}</span></th>
      <td>{formatTime(credential.issuedAt)}</td>
      <td>{credential.expiresAt === null ? 'Never' : formatTime(credential.expiresAt)}</td>
      <td>{formatTime(credential.lastUsedAt)}</td>
      <td><span className={`status ${STATE_CLASS[credential.state]}`}>{STATE_LABEL[credential.state] ?? credential.state}</span>{credential.revokedAt && <small>{formatTime(credential.revokedAt)}</small>}</td>
      {onRevoke && <td>{credential.state === 'Active' && <button type="button" className="secondary-button local-users-danger" disabled={busy === credential.grantId}
        aria-label={`Revoke ${credentialName(credential)}`} onClick={() => onRevoke(credential)}>Revoke</button>}</td>}
    </tr>)}</tbody>
  </table></div>
}
