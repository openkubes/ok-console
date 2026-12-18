import { randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:https'
import { readFile } from 'node:fs/promises'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

const { publicKey, privateKey } = await generateKeyPair('RS256')
const issuer = process.env.LAB_OIDC_ISSUER
const issuerPath = new URL(issuer).pathname
const clients = new Map(await Promise.all([
  ['ok258-lab', process.env.LAB_CANONICAL_ORIGIN, 'oidc-secret'],
  ['ok258-personal', process.env.LAB_CONSOLE_ORIGIN, 'candidate-oidc-secret'],
].map(async ([id, origin, filename]) => [id, {
  redirect: origin + '/api/console/v0/auth/oidc/callback', secret: (await readFile('/fixture/' + filename, 'utf8')).trim(),
}])))
const codes = new Map()
const cert = await readFile('/fixture/tls.crt')
const key = await readFile('/fixture/tls.key')
const send = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
createServer({ cert, key }, async (req, res) => {
  const url = new URL(req.url, issuer)
  if (url.pathname === issuerPath + '/.well-known/openid-configuration' ||
      url.pathname === '/.well-known/openid-configuration' + issuerPath) return send(res, 200, {
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks',
    response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'], code_challenge_methods_supported: ['S256'],
  })
  if (url.pathname === issuerPath + '/jwks') return send(res, 200, { keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] })
  const client = url.searchParams.get('client_id')
  const authorization = clients.get(client)
  if (url.pathname === issuerPath + '/authorize' && authorization && url.searchParams.get('redirect_uri') === authorization.redirect &&
      url.searchParams.get('code_challenge_method') === 'S256') {
    const code = randomUUID()
    codes.set(code, { client, nonce: url.searchParams.get('nonce'), challenge: url.searchParams.get('code_challenge') })
    const callback = new URL(authorization.redirect)
    callback.searchParams.set('state', url.searchParams.get('state'))
    callback.searchParams.set('code', code)
    return res.writeHead(302, { Location: callback.href }).end()
  }
  if (url.pathname === issuerPath + '/token') {
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')
    const fields = basic ? Buffer.from(basic[1], 'base64').toString('utf8').split(':') : []
    const decoded = fields.map(field => decodeURIComponent(field.replaceAll('+', ' ')))
    let body = ''
    for await (const chunk of req) body += chunk
    const params = new URLSearchParams(body)
    const code = codes.get(params.get('code'))
    codes.delete(params.get('code'))
    const credential = clients.get(code?.client)
    const authenticated = !!credential && decoded.length === 2 && decoded[0] === code.client && decoded[1] === credential.secret
    const matchedRedirect = params.get('redirect_uri') === credential?.redirect
    const validChallenge = !!code && createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') === code.challenge
    if (authenticated && matchedRedirect && validChallenge) {
      const idToken = await new SignJWT({ nonce: code.nonce, auth_time: Math.floor(Date.now() / 1000) })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience(code.client)
        .setSubject('federated-reader').setIssuedAt().setExpirationTime('1m').sign(privateKey)
      return send(res, 200, { token_type: 'Bearer', access_token: randomUUID(), id_token: idToken, expires_in: 60 })
    }
    console.error(JSON.stringify({ authenticated, matchedRedirect, validChallenge }))
  }
  send(res, 400, { error: 'invalid_request' })
}).listen(9443, '0.0.0.0')
