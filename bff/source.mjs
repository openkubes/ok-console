import { FixtureObservedStateAdapter } from './adapters/fixtureObservedState.mjs'
import { OpenKubesObservedStateAdapter } from './adapters/openKubesObservedState.mjs'
import { createObservedStateMtlsFetchFromFiles } from './adapters/mtlsFetch.mjs'
import { CLUSTER_UID } from './enrollment/settings.mjs'

const positiveInteger = (value, fallback, name) => {
  const text = value ?? String(fallback)
  const parsed = /^[0-9]+$/.exec(text)?.[0] === text ? Number(text) : NaN
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer.`)
  if (parsed > 2147483647) throw new Error(`${name} must be at most 2147483647.`)
  return parsed
}

export const createObservedStateSource = (environment = process.env, options = {}) => {
  const mode = environment.OK_CONSOLE_OBSERVED_STATE_MODE ?? 'fixture'
  if (mode === 'fixture') return new FixtureObservedStateAdapter(options.fixtureUrl, { now: options.now })
  if (mode !== 'openkubes') throw new Error('OK_CONSOLE_OBSERVED_STATE_MODE must be fixture or openkubes.')
  if (!environment.OK_CONSOLE_OBSERVED_STATE_URL) throw new Error('OK_CONSOLE_OBSERVED_STATE_URL is required in openkubes mode.')
  const sourceUrl = new URL(environment.OK_CONSOLE_OBSERVED_STATE_URL)
  const expectedClusterUid = environment.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID
  if (expectedClusterUid !== undefined && (sourceUrl.protocol !== 'https:' || !CLUSTER_UID.test(expectedClusterUid))) {
    throw new Error('The primary cluster identity pin requires HTTPS and a Kubernetes namespace UID.')
  }
  const loopbackHttp = sourceUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(sourceUrl.hostname)
  const fetchImpl = options.fetchImpl ?? (loopbackHttp ? fetch : createObservedStateMtlsFetchFromFiles({
    caFile: environment.OK_CONSOLE_OBSERVED_STATE_CA_FILE,
    certificateFile: environment.OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE,
    privateKeyFile: environment.OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE,
    reloadIntervalSeconds: environment.OK_CONSOLE_OBSERVED_STATE_TLS_RELOAD_INTERVAL_SECONDS,
  }))

  return new OpenKubesObservedStateAdapter({
    url: sourceUrl,
    expectedClusterUid,
    timeoutMs: positiveInteger(environment.OK_CONSOLE_OBSERVED_STATE_TIMEOUT_MS, 5_000, 'OK_CONSOLE_OBSERVED_STATE_TIMEOUT_MS'),
    staleAfterMs: positiveInteger(environment.OK_CONSOLE_OBSERVED_STATE_STALE_AFTER_MS, 300_000, 'OK_CONSOLE_OBSERVED_STATE_STALE_AFTER_MS'),
    fetchImpl,
    now: options.now,
  })
}

// OK-162 has one explicit secondary endpoint, with its own trust and request deadline.
export const createOk162SecondarySource = (environment = process.env) => {
  const {
    OK_CONSOLE_OK162_SECONDARY_URL: endpoint,
    OK_CONSOLE_OK162_SECONDARY_CA_FILE: caFile,
    OK_CONSOLE_OK162_SECONDARY_CLIENT_CERT_FILE: certificateFile,
    OK_CONSOLE_OK162_SECONDARY_CLIENT_KEY_FILE: privateKeyFile,
  } = environment
  const settings = [endpoint, caFile, certificateFile, privateKeyFile]
  if (settings.every(value => value === undefined)) return undefined
  if (environment.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' || settings.some(value => !value)) {
    throw new Error('The OK-162 secondary source requires explicit openkubes mode, HTTPS and its own mounted mTLS files.')
  }

  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.pathname !== '/api/console-observed-state/v0alpha2' ||
    url.search || url.hash || url.href === new URL(environment.OK_CONSOLE_OBSERVED_STATE_URL).href) {
    throw new Error('The OK-162 secondary source must be a distinct HTTPS v0alpha2 endpoint.')
  }
  return new OpenKubesObservedStateAdapter({
    url,
    fetchImpl: createObservedStateMtlsFetchFromFiles({
      caFile, certificateFile, privateKeyFile,
      reloadIntervalSeconds: environment.OK_CONSOLE_OBSERVED_STATE_TLS_RELOAD_INTERVAL_SECONDS,
    }),
    timeoutMs: 1_000,
    staleAfterMs: positiveInteger(environment.OK_CONSOLE_OBSERVED_STATE_STALE_AFTER_MS, 300_000, 'OK_CONSOLE_OBSERVED_STATE_STALE_AFTER_MS'),
  })
}
