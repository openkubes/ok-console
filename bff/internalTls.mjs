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

/** The chart's OK_CONSOLE_INTERNAL_TLS_NAMES ({"dns": [...], "ips": [...]}) as check input. */
export const expectedNames = (json) => {
  if (!json) return {}
  const { dns = [], ips = [] } = JSON.parse(json)
  if (!Array.isArray(dns) || !Array.isArray(ips) || ![...dns, ...ips].every((name) => typeof name === 'string')) {
    throw new Error('OK_CONSOLE_INTERNAL_TLS_NAMES must be {"dns": [names], "ips": [addresses]}.')
  }
  return { dns, hosts: ips }
}

/** Console startup: the material the Console is about to serve must pass. */
export const requireInternalTls = (material) => {
  const { failures } = checkInternalTls(material)
  if (failures.length) throw new Error(`Internal TLS material failed validation: ${failures.join(', ')}. See the chart README, Keys and certificates.`)
}

// Preflight entry: piped into a running pod (`node -`), or run as a file in the restricted fallback Pod.
if ((process.argv[1] === '-' || process.argv[1]?.endsWith('internalTls.mjs')) && /^--expect-(dns|host|names)$/.test(process.argv[2] ?? '')) {
  const args = process.argv.slice(2)
  const values = (flag) => args.flatMap((arg, index) => arg === flag && args[index + 1] ? [args[index + 1]] : [])
  const file = (variable, fallback) => readFileSync(process.env[variable] || fallback)
  try {
    const { failures, leaf, anchors } = checkInternalTls({
      cert: file('OK_CONSOLE_LOCAL_TLS_CERT_FILE', '/run/secrets/ok-console/tls/tls.crt'),
      key: file('OK_CONSOLE_LOCAL_TLS_KEY_FILE', '/run/secrets/ok-console/tls/tls.key'),
      ca: file('OK_CONSOLE_LOCAL_TLS_CA_FILE', '/run/secrets/ok-console/tls/ca.crt'),
      dns: [...values('--expect-dns'), ...(expectedNames(values('--expect-names')[0]).dns ?? [])],
      hosts: [...values('--expect-host'), ...(expectedNames(values('--expect-names')[0]).hosts ?? [])],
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
