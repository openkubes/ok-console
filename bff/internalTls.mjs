// Internal PKI check (<release>-tls): the Console leaf that the backend and the Outbound receiver serve, its key and the
// chart CA that registered Producers trust. One implementation for two callers:
// - Console startup (server.mjs) refuses to serve material that fails;
// - the upgrade preflight pipes this file into the *running* Console pod, which may be an older release:
//     kubectl exec -i deploy/<release>-console -c console -- \
//       /nodejs/bin/node --input-type=module - --expect-names '<OK_CONSOLE_INTERNAL_TLS_NAMES of the candidate>' < bff/internalTls.mjs
//   It prints PASS or FAIL with reasons and fingerprints only. Keys never leave the pod.
// Self-contained on purpose (node:crypto only), so it runs in images that predate it.
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'

const PEM = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g
const certificates = (material, name) => {
  const pems = String(material).match(PEM)
  if (!pems?.length) throw new Error(`${name} contains no certificate.`)
  return pems.map((pem) => new X509Certificate(pem))
}
const covers = (leaf, name) => isIP(name) ? leaf.checkIP(name) !== undefined
  : leaf.checkHost(name, { subject: 'never', wildcards: false }) !== undefined

/** Returns { failures, leaf, anchors } with stable failure codes; never includes key material. */
export const checkInternalTls = ({ cert, key, ca, dns = [], hosts = [], time = Date.now() }) => {
  const failures = []
  const chain = certificates(cert, 'The certificate')
  const anchors = certificates(ca, 'ca.crt')
  const [leaf] = chain
  try {
    if (!leaf.checkPrivateKey(createPrivateKey(key))) failures.push('KEY_MISMATCH')
  } catch {
    failures.push('KEY_UNREADABLE')
  }
  const current = (certificate) => Date.parse(certificate.validFrom) <= time && time <= Date.parse(certificate.validTo)
  if (!current(leaf)) failures.push('LEAF_NOT_CURRENT')
  // The leaf must chain to ca.crt, directly or through intermediates in the certificate file.
  // Every certificate on the path (intermediates and the issuing CA) must be within its validity too.
  let subject = leaf
  let anchor
  for (let depth = 0; depth < 5 && !anchor; depth += 1) {
    const issuedBy = (candidate) => subject.checkIssued(candidate) && subject.verify(candidate.publicKey)
    anchor = anchors.find(issuedBy)
    if (!anchor) {
      const next = chain.slice(1).find(issuedBy)
      if (!next || next === subject) break
      if (!current(next)) failures.push('INTERMEDIATE_NOT_CURRENT')
      subject = next
    }
  }
  if (!anchor) failures.push('CHAIN_NOT_TO_CA')
  else if (!current(anchor)) failures.push('CA_NOT_CURRENT')
  for (const name of [...dns, ...hosts]) if (!covers(leaf, name)) failures.push(`NAME_NOT_COVERED ${name}`)
  return { failures, leaf, anchors }
}

const NAMES_SHAPE = 'The internal TLS names must be the chart\'s {"dns": [names], "ips": [addresses]} with the Service name <release>-console.<namespace>.svc.'

/**
 * The chart's OK_CONSOLE_INTERNAL_TLS_NAMES ({"dns": [...], "ips": [...]}) as check input. Strict: a non-empty set that
 * includes the Service name; an empty, partial or malformed value is refused, never treated as "nothing to check".
 */
export const requiredNames = (json) => {
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error(NAMES_SHAPE)
  }
  const { dns, ips = [] } = parsed ?? {}
  const valid = Array.isArray(dns) && Array.isArray(ips) && [...dns, ...ips].every((name) => typeof name === 'string' && name.length > 0)
  if (!valid || !dns.some((name) => name.endsWith('.svc'))) throw new Error(NAMES_SHAPE)
  return { dns, hosts: ips }
}

/** Console startup: the chart sets the names; images run without it (development) check key, dates and chain only. */
export const expectedNames = (json) => json === undefined ? {} : requiredNames(json)

/** Console startup: the material the Console is about to serve must pass. */
export const requireInternalTls = (material) => {
  const { failures } = checkInternalTls(material)
  if (failures.length) throw new Error(`Internal TLS material failed validation: ${failures.join(', ')}. See the chart README, Keys and certificates.`)
}

// Preflight entry: piped into a running pod (`node -`), or run as a file in the restricted fallback Pod. It requires the
// candidate's names (--expect-names '<OK_CONSOLE_INTERNAL_TLS_NAMES>'); missing, empty or invalid names FAIL.
if ((process.argv[1] === '-' || process.argv[1]?.endsWith('internalTls.mjs')) && process.argv[2] === '--expect-names') {
  const file = (variable, fallback) => readFileSync(process.env[variable] || fallback)
  try {
    const names = requiredNames(process.argv[3] ?? '')
    const { failures, leaf, anchors } = checkInternalTls({
      cert: file('OK_CONSOLE_LOCAL_TLS_CERT_FILE', '/run/secrets/ok-console/tls/tls.crt'),
      key: file('OK_CONSOLE_LOCAL_TLS_KEY_FILE', '/run/secrets/ok-console/tls/tls.key'),
      ca: file('OK_CONSOLE_LOCAL_TLS_CA_FILE', '/run/secrets/ok-console/tls/ca.crt'),
      ...names,
    })
    console.log(failures.length ? `FAIL ${failures.join('; ')}` : 'PASS')
    console.log(`leaf sha256 ${leaf.fingerprint256} valid until ${leaf.validTo}`)
    for (const anchor of anchors) console.log(`ca sha256 ${anchor.fingerprint256}`)
    process.exitCode = failures.length ? 1 : 0
  } catch (error) {
    console.log(`FAIL ${error.message}`)
    process.exitCode = 1
  }
}
