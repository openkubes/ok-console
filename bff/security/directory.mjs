// D3 unified user directory: owner-controlled configuration (OIDC subject mappings, native issuer account mappings)
// projected for exactly one installation scope. Read-only; never seeds, keys or tokens.

export const LOCAL_PROVIDER_ID = 'installation-local'

/** Runtime entries from parsed OIDC subject mappings, tagged with their environment and tenants (server-side only). */
export const federatedEntries = (subjects, { providerId, environmentId }) => subjects.map(subject => ({
  identityId: subject.identityId, displayName: subject.displayName, providerId, subjectId: subject.providerSubject,
  permissions: [...subject.permissions], environmentId, tenantIds: [...subject.tenantIds],
}))

/** Runtime entries from loaded kubeconfig profiles: each native account tagged with its issuer route's ownership. */
export const nativeEntries = profiles => [...profiles.values()].flatMap(profile => (profile.nativeIssuer?.accounts ?? []).map(account => ({
  clusterId: profile.nativeIssuer.clusterId, clusterName: profile.nativeIssuer.clusterName, providerId: account.providerId,
  subjectId: account.subjectId, serviceAccount: account.serviceAccount.name, namespace: account.namespace ?? null,
  environmentId: profile.nativeIssuer.environmentId, tenantId: profile.nativeIssuer.tenantId,
})))

/**
 * The browser view for one scope (environment + the installation tenant). Fail closed: entries without matching
 * ownership tags are omitted; native mappings are joined to subjects on the server, so raw IdP subject IDs, provider
 * keys and ownership tags never leave it; a mapping whose subject is unknown or out of scope is omitted.
 */
export function scopeDirectory({ federated = [], kubernetesAccounts = [] }, { environmentId, tenantIds: [tenantId] }) {
  const accounts = kubernetesAccounts.filter(account => account.environmentId === environmentId && account.tenantId === tenantId)
  const view = account => ({ clusterId: account.clusterId, clusterName: account.clusterName, serviceAccount: account.serviceAccount, namespace: account.namespace })
  const subjects = federated.filter(subject => subject.providerId !== LOCAL_PROVIDER_ID && subject.environmentId === environmentId
    && Array.isArray(subject.tenantIds) && subject.tenantIds.includes(tenantId))
  return {
    federated: subjects.map(subject => ({
      identityId: subject.identityId, displayName: subject.displayName, providerId: subject.providerId, permissions: [...subject.permissions],
      kubernetesAccounts: accounts.filter(account => account.providerId === subject.providerId && account.subjectId === subject.subjectId).map(view),
    })),
    // Local accounts are named by their account ID, which the same administrator already sees in the account list.
    localAccounts: accounts.filter(account => account.providerId === LOCAL_PROVIDER_ID).map(account => ({ accountId: account.subjectId, ...view(account) })),
  }
}
