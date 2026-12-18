import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const requiredKeys = ['routeId', 'clusterUid', 'apiServer', 'apiCa', 'oidcIssuer', 'oidcClientId']
const optionalKeys = ['oidcIssuerCa', 'oidcIssuerSystemTrust']
const invalid = () => new Error('Invalid kubeconfig access profiles configuration.')

function parseProfiles(text) {
  const document = JSON.parse(text)
  // JSON.parse keeps the last value of a duplicate member. Check the original keys,
  // including escaped spellings, after the parser has established valid JSON syntax.
  const stack = []
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    if (token === '{') stack.push(new Set())
    if (token === '}') stack.pop()
    if (key !== undefined) {
      const name = JSON.parse(key)
      if (stack.at(-1).has(name)) throw invalid()
      stack.at(-1).add(name)
    }
  }
  return document
}

const hasControls = value => [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)

const https = (value) => {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/.test(value) ||
      hasControls(value) || !URL.canParse(value)) throw invalid()
  // Preserve the provisioned issuer spelling for OIDC discovery and issuer matching.
  return value
}

const ca = (value) => {
  if (typeof value !== 'string' || value.length > 64 * 1024) throw invalid()
  const certs = value.trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)
  for (const cert of certs) {
    const encoded = /^-----BEGIN CERTIFICATE-----\r?\n((?:[A-Za-z0-9+/=]+\r?\n)+)-----END CERTIFICATE-----$/.exec(cert)?.[1]
    if (!encoded) throw invalid()
    const base64 = encoded.replace(/\r?\n/g, '')
    const der = Buffer.from(base64, 'base64')
    const parsed = new X509Certificate(der)
    if (der.toString('base64') !== base64 || !parsed.raw.equals(der) || !parsed.ca) throw invalid()
  }
  return Buffer.from(value).toString('base64')
}

export async function loadKubeconfigProfiles(file, routes, fileReader = readFile) {
  const profiles = new Map()
  if (file === undefined) return profiles
  try {
    if (typeof file !== 'string' || !file.startsWith('/')) throw invalid()
    const bytes = await fileReader(file)
    if (bytes.length > 2 * 1024 * 1024) throw invalid()
    const document = parseProfiles(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!Array.isArray(document)) throw invalid()
    for (const entry of document) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
      if (Object.keys(entry).some(key => !requiredKeys.includes(key) && !optionalKeys.includes(key))) throw invalid()
      const { routeId, clusterUid, oidcClientId } = entry
      // Only the parsed, UID-pinned Pull declarations can confer access.
      const route = routes.get(routeId)
      if (!route?.expectedClusterUid || route.expectedClusterUid !== clusterUid) throw invalid()
      if (typeof oidcClientId !== 'string' || !oidcClientId.trim() || hasControls(oidcClientId)) throw invalid()
      if (profiles.has(routeId)) throw invalid()
      const issuerCa = Object.hasOwn(entry, 'oidcIssuerCa')
      const systemTrust = Object.hasOwn(entry, 'oidcIssuerSystemTrust')
      if (issuerCa === systemTrust || (systemTrust && entry.oidcIssuerSystemTrust !== true)) throw invalid()
      profiles.set(routeId, Object.freeze({
        clusterUid, oidcClientId, apiServer: https(entry.apiServer), apiCa: ca(entry.apiCa),
        oidcIssuer: https(entry.oidcIssuer), ...(issuerCa ? { oidcIssuerCa: ca(entry.oidcIssuerCa) } : {}),
      }))
    }
    if (new Set([...profiles.values()].map(profile => profile.clusterUid)).size !== profiles.size) throw invalid()
    return profiles
  } catch {
    throw invalid()
  }
}
