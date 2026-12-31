# Console v1.5.0 acceptance for federated Viewers

The integration coordinator should repeat these checks on the combined release candidate with UAM-3b and OK-294. Use a disposable lab, two consenting test identities and a separate Super Admin session. Record outcomes without personal data, raw subjects or session material.

A legacy display name may itself be an email string until the next login. Only the explicit verified field indicates provider verification. A string such as `"true"` does not qualify. If the directory limit hides a user, stop and investigate before changing grants.

1. Apply migration 038 twice to a populated 037 database. Existing users and grants must survive. Historical email has no verification provenance. Sign in with an IdP that issues a name, email and boolean `email_verified=true`. Confirm the verified address appears in the Super Admin Console access view. Repeat without verification. The address must disappear from the verified field.
2. Sign in two users with identical display names and no email. Verify both are pending before approval. Match each full directory key to the independently verified provider and subject in the private directory. Never infer identity from display name, email, list order or sign-in time.
3. In Users → Console access, confirm each option, selected account, active grant and removal confirmation shows the correct full key. Repeat with the order reversed. Check a narrow viewport and keyboard navigation. Local accounts and configuration-only identities remain usable.
4. Grant Viewer on a single selected demo namespace to each identity. Confirm only that namespace is visible, other namespaces and cluster-wide inventory remain restricted, and no Native Access or kubeconfig rights are created. A Viewer cannot read the administrator directory. Verify UAM-3b cluster-wide read is unchanged and OK-294 still rejects empty target assignments.
5. Remove one grant by its exact ID after checking the matching account in the confirmation. The next protected read must lose access. The other user must retain the original grant and access. Recheck after a fresh login. Remove only test-created grants.

Stop on any identity ambiguity or scope drift. Keep external onboarding closed until the corrected release passes a live rehearsal.
