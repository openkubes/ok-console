import { performance } from 'node:perf_hooks'
import { createObservedStateMtlsFetch } from '../adapters/mtlsFetch.mjs'
import { createTlsPairReload, TLS_RELOAD_INTERVAL_MS } from '../tlsFiles.mjs'

export const createEnrolledClientTls = ({ certificateFile, privateKeyFile, clientIdentity, routeId, now = () => performance.now() }) => {
  let active
  const reload = createTlsPairReload({
    certificateFile, privateKeyFile,
    matchesIdentity: (leaf) => {
      // Node escapes embedded commas in SAN values. The configured SPIFFE URI
      // needs no escaping, and no second URI may share this leaf.
      const uris = leaf.subjectAltName?.split(', ').filter(item => item.startsWith('URI:'))
      return uris?.length === 1 && uris[0] === `URI:${clientIdentity}`
    },
    publish: (pair) => { active = pair },
    warning: `Enrolled Pull TLS reload failed for route ${routeId}; keeping any last good material.`,
  })
  reload()
  let nextCheck = now() + TLS_RELOAD_INTERVAL_MS
  return () => {
    const time = now()
    if (time >= nextCheck) {
      nextCheck = time + TLS_RELOAD_INTERVAL_MS
      reload()
    }
    return active
  }
}

export const createEnrolledRouteFetch = (route, row) => async (input, options) => {
  const pair = route.readClientTls()
  if (!pair) throw new Error('Enrolled Pull TLS material is unavailable.')
  // Trust remains per request, even when the route falls back to a last-good pair.
  return createObservedStateMtlsFetch({ ca: row.server_certificate, certificate: pair.cert, privateKey: pair.key })(input, options)
}
