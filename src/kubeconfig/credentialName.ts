import type { KubeconfigCredential } from '../identity/localUsersClient'

/** A short, stable reference for a credential; the full grant ID is in the tooltip. Never a token. */
export const credentialName = (credential: Pick<KubeconfigCredential, 'grantId' | 'label'>) => credential.label ?? `Credential ${credential.grantId.slice(0, 8)}`
