import { createPrivateKey, X509Certificate } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { createSecureContext } from 'node:tls'

const MAX_TLS_FILE_BYTES = 64 * 1024
export const MIN_RELOADED_TLS_VERSION = 'TLSv1.3'
export const TLS_RELOAD_INTERVAL_MS = 30_000

export const tlsFileState = (path, name) => {
  if (!path) throw new Error(`${name} is required for the observed-state mTLS profile.`)
  let metadata
  try {
    // Follow the symlink so a kubelet ..data swap changes the target identity.
    metadata = statSync(path, { bigint: true })
  } catch {
    throw new Error(`${name} must reference a mounted regular file.`)
  }
  if (!metadata.isFile()) throw new Error(`${name} must reference a mounted regular file.`)
  if (metadata.size < 1 || metadata.size > MAX_TLS_FILE_BYTES) {
    throw new Error(`${name} must contain between 1 and ${MAX_TLS_FILE_BYTES} bytes.`)
  }
  return [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':')
}

export const readTlsFile = (path) => {
  // Check the opened file too: a path can change between the pathname stat and open.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const metadata = fstatSync(fd)
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > MAX_TLS_FILE_BYTES) {
      throw new Error('Unexpected TLS file type or size.')
    }
    const bytes = Buffer.allocUnsafe(MAX_TLS_FILE_BYTES + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length < 1 || length > MAX_TLS_FILE_BYTES) throw new Error('Unexpected TLS file size.')
    return bytes.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

export const parseCertificates = (material) => {
  const text = material.toString('utf8')
  const pattern = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g
  const certificates = text.match(pattern)
  if (!certificates?.length || text.replace(pattern, '').trim()) throw new Error('Invalid TLS certificate bundle.')
  // OpenSSL's trust-store loader can skip malformed entries; validate every PEM first.
  for (const pem of certificates) new X509Certificate(pem)
  return certificates
}

export const certificateIsCurrent = (certificate, time) =>
  Date.parse(certificate.validFrom) <= time && time <= Date.parse(certificate.validTo)

export const requireMatchingPrivateKey = (leaf, key) => {
  // OpenSSL may load a context without pairing a certificate and key of different algorithms.
  if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error('TLS private key does not match the leaf.')
}

const TLS13_KEY_TYPES = new Set(['rsa', 'rsa-pss', 'ed25519', 'ed448'])
const TLS13_EC_CURVES = new Set(['prime256v1', 'secp384r1', 'secp521r1'])

export const requireTls13Leaf = (leaf) => {
  const { asymmetricKeyType, asymmetricKeyDetails } = leaf.publicKey
  const supported = asymmetricKeyType === 'ec' ? TLS13_EC_CURVES.has(asymmetricKeyDetails?.namedCurve)
    : TLS13_KEY_TYPES.has(asymmetricKeyType)
  if (!supported) throw new Error('The TLS leaf uses an unsupported key type or curve for TLS 1.3.')
}

export const createTlsPairReload = ({ certificateFile, privateKeyFile, matchesIdentity, publish, warning }) => {
  const fileState = () => [tlsFileState(certificateFile, 'TLS certificate'), tlsFileState(privateKeyFile, 'TLS key')].join('|')
  let activeState
  let warned = false
  return () => {
    try {
      const state = fileState()
      if (state !== activeState) {
        const cert = readTlsFile(certificateFile)
        const leaf = new X509Certificate(parseCertificates(cert)[0])
        const key = readTlsFile(privateKeyFile)
        if (!certificateIsCurrent(leaf, Date.now()) || !matchesIdentity(leaf)) throw new Error('Invalid TLS leaf.')
        const pair = { cert, key, minVersion: MIN_RELOADED_TLS_VERSION }
        requireMatchingPrivateKey(leaf, key)
        requireTls13Leaf(leaf)
        createSecureContext(pair)
        if (fileState() !== state) throw new Error('TLS files changed during load.')
        publish(pair)
        activeState = state
      }
      warned = false
    } catch {
      if (!warned) console.warn(warning)
      warned = true
    }
  }
}
