// Internal PKI check (<release>-tls): the Console leaf that the backend and the Outbound receiver serve, its key and the
// chart CA that registered Producers trust. One implementation for two callers:
// - Console startup (server.mjs) refuses to serve material that fails;
// - the upgrade preflight pipes this file into the *running* Console pod, which may be an older release:
//     kubectl exec -i deploy/<release>-console -c console -- \
//       /nodejs/bin/node --input-type=module - --expect-dns <name> … [--expect-host <receiver host or IP>] < bff/internalTls.mjs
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
  if (!(Date.parse(leaf.validFrom) <= time && time <= Date.parse(leaf.validTo))) failures.push('LEAF_NOT_CURRENT')
  // The leaf must chain to ca.crt, directly or through intermediates in the certificate file.
  let current = leaf
  let anchored = false
  for (let depth = 0; depth < 5 && !anchored; depth += 1) {
    const issuedBy = (candidate) => current.checkIssued(candidate) && current.verify(candidate.publicKey)
    if (anchors.some(issuedBy)) anchored = true
    else {
      const next = chain.slice(1).find(issuedBy)
      if (!next || next === current) break
      current = next
    }
  }
  if (!anchored) failures.push('CHAIN_NOT_TO_CA')
  for (const name of [...dns, ...hosts]) if (!covers(leaf, name)) failures.push(`NAME_NOT_COVERED ${name}`)
  return { failures, leaf, anchors }
}

/** Console startup: the material the Console is about to serve must pass. */
export const requireInternalTls = (material) => {
  const { failures } = checkInternalTls(material)
  if (failures.length) throw new Error(`Internal TLS material failed validation: ${failures.join(', ')}. See the chart README, Keys and certificates.`)
}

if (process.argv[1] === '-' && process.argv.includes('--expect-dns')) {
  const args = process.argv.slice(2)
  const values = (flag) => args.flatMap((arg, index) => arg === flag && args[index + 1] ? [args[index + 1]] : [])
  const file = (variable, fallback) => readFileSync(process.env[variable] || fallback)
  try {
    const { failures, leaf, anchors } = checkInternalTls({
      cert: file('OK_CONSOLE_LOCAL_TLS_CERT_FILE', '/run/secrets/ok-console/tls/tls.crt'),
      key: file('OK_CONSOLE_LOCAL_TLS_KEY_FILE', '/run/secrets/ok-console/tls/tls.key'),
      ca: file('OK_CONSOLE_LOCAL_TLS_CA_FILE', '/run/secrets/ok-console/tls/ca.crt'),
      dns: values('--expect-dns'), hosts: values('--expect-host'),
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
