import { IdentityError } from './localIdentity.mjs'
import { validateCsrf } from './session.mjs'
import { securityPolicyDraft } from './securityPolicyStore.mjs'
import { validMfa } from './securityPolicy.mjs'

const settingsPath = '/api/console/v0/settings/security'
const draftKeys = ['revision', 'localTotp', 'idleMinutes', 'maximumMinutes']
const writeKeys = [...draftKeys, 'password', 'code']
const validInput = (input, keys) => input && !Array.isArray(input) && typeof input === 'object'
  && Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key))

export function createSecuritySettingsHandler({ floor, store, identity, authorize, oidcProvider, expectedOrigin }) {
  async function verified(request) {
    const { decision, context } = await authorize(request)
    const subject = context?.subject
    // A password-only Local Super Admin is eligible only while TOTP is Disabled (founder D1); the session store already
    // refuses such sessions once TOTP is Required.
    const eligible = subject?.method === 'Local'
      ? subject.providerId === 'installation-local' && subject.assurance.includes('Password')
      // OIDC MFA stays with the identity provider; administering Security needs its signed pwd and otp on every sign-in.
      : subject?.method === 'OIDC' && subject.providerId === oidcProvider && validMfa(floor.requiredAmr)
    if (!decision.allowed || !eligible) throw new IdentityError(403)
    return context
  }

  async function commit({ request, actor, revision, draft, signal, correlationId }) {
    return store.apply({ expectedRevision: revision, draft, actor, identity: identity(), correlationId, signal,
      recheck: async () => {
        if ((await verified(request)).sessionId !== actor.sessionId) throw new IdentityError(401)
      } })
  }

  const limits = { maximumIdleMinutes: floor.idleMinutes, maximumLifetimeMinutes: floor.maximumMinutes,
    minimumLocalTotp: floor.localTotp }
  const handler = async ({ request, response, readJson, correlationId }) => {
    if (request.url !== settingsPath) return false
    const reply = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(data))
      return true
    }
    const controller = new AbortController()
    const close = () => controller.abort()
    response.once('close', close)
    try {
      if (!['GET', 'PUT'].includes(request.method)) throw new IdentityError(405, 'METHOD_NOT_ALLOWED')
      const actor = await verified(request)
      const current = await store.current()
      if (actor.securityPolicyRevision !== current.revision) throw new IdentityError(401, 'SESSION_ENDED')
      const editable = floor.management === 'console'
      if (request.method === 'GET') return reply(200, { data: { ...current, limits, editable, reauthentication: actor.subject.method === 'OIDC' ? 'oidc' : 'local-totp' } })
      if (editable && actor.subject.method === 'OIDC') throw new IdentityError(428, 'FEDERATED_REAUTHENTICATION_REQUIRED')
      if (!editable || !validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
        token: request.headers['x-csrf-token'], context: actor })) throw new IdentityError(403)
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new IdentityError(415)
      const input = await readJson(request, 4096)
      // The code is optional: tightening needs only the password (founder D1).
      if (!validInput(input, writeKeys) && !validInput(input, writeKeys.filter(key => key !== 'code'))) {
        throw new IdentityError(400)
      }
      if (input.revision !== current.revision) throw new IdentityError(409, 'SECURITY_POLICY_CHANGED')
      const draft = securityPolicyDraft(floor, input)
      // Relaxing (TOTP Disabled, longer idle or maximum) needs password and a fresh authenticator code. Tightening,
      // such as a password-only Super Admin turning TOTP back on, needs the current password.
      const relaxes = (draft.localTotp === 'disabled' && current.localTotp === 'required')
        || draft.idleMinutes > current.idleMinutes || draft.maximumMinutes > current.maximumMinutes
      await identity().verifySecurityReauthentication(actor, input, correlationId, { relaxes })
      controller.signal.throwIfAborted()
      const after = await commit({ request, actor, revision: input.revision, draft, signal: controller.signal, correlationId })
      return reply(200, { data: { ...after, editable: false, signInRequired: true } })
    } catch (error) {
      if (response.destroyed) return true
      const status = error instanceof IdentityError ? error.status : 503
      return reply(status, { error: { code: error instanceof IdentityError && error.code
        ? error.code : status === 503 ? 'SOURCE_UNAVAILABLE' : 'SECURITY_SETTINGS_REJECTED' } })
    } finally { response.off('close', close) }
  }

  handler.prepareOidc = async ({ request, readJson }) => {
    const actor = await verified(request)
    if (floor.management !== 'console' || actor.subject.method !== 'OIDC' ||
      !validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
        token: request.headers['x-csrf-token'], context: actor })) throw new IdentityError(403)
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new IdentityError(415)
    const input = await readJson(request, 4096)
    if (!validInput(input, draftKeys)) throw new IdentityError(400)
    const policy = await store.current()
    if (input.revision !== policy.revision || actor.securityPolicyRevision !== policy.revision) {
      throw new IdentityError(409, 'SECURITY_POLICY_CHANGED')
    }
    return { sessionId: actor.sessionId, subjectId: actor.subject.subjectId, providerId: actor.subject.providerId,
      revision: policy.revision, draft: securityPolicyDraft(floor, input), requestedAt: Math.ceil(Date.now() / 1000) }
  }

  handler.finishOidc = async ({ request, authorization, claims, pending, correlationId }) => {
    const actor = await verified(request)
    if (floor.management !== 'console' || actor.subject.method !== 'OIDC' || actor.sessionId !== pending.sessionId ||
      actor.subject.providerId !== pending.providerId || actor.subject.subjectId !== pending.subjectId ||
      authorization.subject.id !== actor.subject.id || authorization.subject.subjectId !== pending.subjectId ||
      authorization.subject.providerId !== pending.providerId ||
      !Number.isSafeInteger(claims.auth_time) || claims.auth_time < pending.requestedAt ||
      claims.auth_time > Math.floor(Date.now() / 1000) + 30) throw new IdentityError(403)
    const draft = securityPolicyDraft(floor, pending.draft)
    await commit({ request, actor, revision: pending.revision, draft, correlationId })
  }
  return handler
}
