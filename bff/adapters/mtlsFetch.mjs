import { X509Certificate } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { createSecureContext } from 'node:tls'
import { createAttempt, attachAttempt } from '../diagnostics.mjs'

import { sourceHttpError } from './sourceFailure.mjs'

import { certificateIsCurrent, MIN_RELOADED_TLS_VERSION as MIN_TLS_VERSION, parseCertificates, readTlsFile, requireMatchingPrivateKey, requireTls13Leaf, tlsFileState } from '../tlsFiles.mjs'

const fetchWithTls = (tls) =>
  (input, options = {}) => new Promise((resolve, reject) => {
    const url = input instanceof URL ? input : new URL(input)
    if (url.protocol !== 'https:') {
      reject(new Error('Observed-state mTLS transport requires HTTPS.'))
      return
    }
    const attempt = options.sourceAttempt ?? createAttempt()
    attempt.phase(url.hostname.match(/^[0-9.]+$/) || url.hostname.includes(':') ? 'CONNECT' : 'DNS')
    let responseStream
    const request = httpsRequest(url, {
      method: options.method ?? 'GET',
      headers: Object.fromEntries(new Headers(options.headers).entries()),
      signal: options.signal,
      ...tls,
      minVersion: MIN_TLS_VERSION,
      rejectUnauthorized: true,
      agent: false,
    }, (response) => {
      if (!options.sourceAttempt) response.once('close', () => attempt.finish())
      attempt.complete('headers', 'HEADERS_RECEIVED', 'BODY')
      // Fetch forbids bodies for these statuses, even an empty Node stream.
      const bodyless = [204, 205, 304].includes(response.statusCode)
      if (bodyless) response.resume()
      if (!bodyless) responseStream = response
      try { resolve(new Response(bodyless ? null : Readable.toWeb(response), {
        status: response.statusCode,
        statusText: response.statusMessage,
        headers: response.headers,
      })) } catch (error) {
        response.destroy()
        // A parsed non-success status remains authoritative if Fetch rejects
        // its status range, reason phrase or headers.
        attempt.phase('AWAIT_HEADERS')
        reject(response.statusCode < 200 || response.statusCode >= 300 ? sourceHttpError(response.statusCode) : error)
      }
    })
    request.on('socket', (socket) => {
      socket.once('lookup', (error) => { if (!error) attempt.complete('dns', 'DNS_RESOLVED', 'CONNECT') })
      socket.once('connect', () => attempt.complete('connect', 'TCP_CONNECTED', 'TLS_HANDSHAKE'))
      socket.once('secureConnect', () => attempt.complete('tls', 'TLS_ESTABLISHED', 'AWAIT_HEADERS'))
    })
    request.once('upgrade', (response, socket) => {
      socket.destroy()
      reject(sourceHttpError(response.statusCode))
    })
    request.once('error', (error) => {
      // After headers the fetch promise has resolved; preserve the own code
      // on its body instead of Node replacing it with an aborted reset.
      responseStream?.destroy(error)
      reject(attachAttempt(error, attempt))
    })
    request.end()
  })

export const createObservedStateMtlsFetch = ({ ca, certificate, privateKey }) => {
  if (!ca?.length || !certificate?.length || !privateKey?.length) {
    throw new Error('Observed-state mTLS requires CA, client certificate and private key material.')
  }
  return fetchWithTls({ ca, cert: certificate, key: privateKey })
}

export const createObservedStateMtlsFetchFromFiles = ({
  caFile, certificateFile, privateKeyFile, reloadIntervalSeconds = 30, now = () => performance.now(),
  clock = () => Date.now(),
}) => {
  const seconds = Number(reloadIntervalSeconds)
  if (/[^0-9]/.test(String(reloadIntervalSeconds)) || !(seconds >= 1 && seconds <= 3600)) {
    throw new Error('OK_CONSOLE_OBSERVED_STATE_TLS_RELOAD_INTERVAL_SECONDS must be an integer from 1 to 3600.')
  }
  const fileState = () => [
    tlsFileState(caFile, 'OK_CONSOLE_OBSERVED_STATE_CA_FILE'),
    tlsFileState(certificateFile, 'OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE'),
    tlsFileState(privateKeyFile, 'OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE'),
  ].join('|')

  const invalid = (name) => new Error(`Invalid observed-state mTLS material in ${name}.`)
  // requireCurrent applies to reloads: never replace working material with an expired or
  // not-yet-valid client leaf, or with a trust bundle that has no currently valid certificate.
  const load = (state, { requireCurrent }) => {
    let ca, cert, key, leaf
    try {
      ca = parseCertificates(readTlsFile(caFile))
    } catch {
      throw invalid('OK_CONSOLE_OBSERVED_STATE_CA_FILE')
    }
    try {
      cert = readTlsFile(certificateFile)
      leaf = new X509Certificate(parseCertificates(cert)[0])
    } catch {
      throw invalid('OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE')
    }
    if (requireCurrent) {
      const time = clock()
      if (!certificateIsCurrent(leaf, time)) throw invalid('OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE')
      if (!ca.some(pem => certificateIsCurrent(new X509Certificate(pem), time))) throw invalid('OK_CONSOLE_OBSERVED_STATE_CA_FILE')
    }
    let secureContext
    try {
      key = readTlsFile(privateKeyFile)
      requireMatchingPrivateKey(leaf, key)
      if (requireCurrent) requireTls13Leaf(leaf)
      secureContext = createSecureContext({ ca, cert, key, minVersion: MIN_TLS_VERSION })
    } catch {
      // A key/leaf mismatch or a CA the context refuses lands here too; name both client files.
      throw invalid('OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE or OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE')
    }
    if (fileState() !== state) throw new Error('Observed-state mTLS files changed during load.')
    return { state, fetch: fetchWithTls({ secureContext }) }
  }

  let active = load(fileState(), { requireCurrent: false })
  const intervalMs = seconds * 1000
  let nextCheck = now() + intervalMs
  return (input, options) => {
    const time = now()
    if (time >= nextCheck) {
      nextCheck = time + intervalMs
      try {
        const state = fileState()
        if (state !== active.state) active = load(state, { requireCurrent: true })
      } catch {
        console.warn('Observed-state mTLS reload failed; keeping the last good material.')
      }
    }
    // Each invocation uses one context; a reload never mutates or closes an active socket.
    return active.fetch(input, options)
  }
}
