// A development-only composition. The standard Console entry point never registers these routes.
import { createServer } from 'node:https'
import { createConsoleServer } from '../bff/server.mjs'
import { readSessionCookie } from '../bff/security/session.mjs'

export const createOkaiDevServer = ({ env, tls, isolatedInvestigationTrial }) => createConsoleServer({
  env,
  fixtureInvestigations: true,
  isolatedInvestigationTrial,
  serverFactory: (handler) => {
    const host = new URL(env.OK_CONSOLE_ORIGIN).host
    return createServer({ ...tls, minVersion: 'TLSv1.2' }, (request, response) => {
      if (request.headers.host !== host
        || Object.keys(request.headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-'))) {
        response.writeHead(403, { 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      return handler(request, response)
    })
  },
})

export const issueFixtureIdentity = (runtime, env, id = 'fixture-operator') => runtime.sessionRuntime.sessionStore.create({
  subject: { id, providerId: 'okai-fixture-issuer', subjectId: id, displayName: id, method: 'OIDC', assurance: ['Isolated fixture'] },
  scope: { environmentId: env.OK_CONSOLE_ENVIRONMENT_ID, tenantIds: [env.OK_CONSOLE_TENANT_ID] },
  permissions: ['platform.read', 'clusters.read', 'evidence.read'],
  authorizationRevision: env.OK_CONSOLE_AUTHORIZATION_REVISION,
})

export const fixtureBrowserCookies = (issued, origin) => [
  { name: '__Host-ok_console_session', value: readSessionCookie(issued.cookie), url: origin, secure: true, httpOnly: true, sameSite: 'Lax' },
  { name: '__Host-ok_console_csrf', value: issued.csrfToken, url: origin, secure: true, sameSite: 'Strict' },
]
