// Explicit local development entry point. Neither standard Console nor sealed launchers load it.
import { randomBytes } from 'node:crypto'
import { readFile, lstat } from 'node:fs/promises'
import { once } from 'node:events'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createOkaiDevServer, fixtureBrowserCookies, issueFixtureIdentity } from '../okai-dev.mjs'
import { createProfileBInvestigation } from './adr021.mjs'

const policy = 'okai-functional-local-development'
const failureStates = new Set(['provider_unavailable', 'busy', 'timeout', 'rejected', 'restart_required'])
const presentation = Object.freeze({
  startTimeoutMs: 95_000,
  staticRoot: new URL('../../dist-okai-functional/', import.meta.url),
  failureDetail: (state) => failureStates.has(state) ? { investigationState: state } : undefined,
  noticeBySchema: Object.freeze({
    'openkubes.console.investigation-result/v1alpha7': Object.freeze({
      code: 'SYNTHETIC_FIXTURE',
      message: 'Recorded synthetic Pod evidence. The Console verified evidence provenance and checked the proposed claims. No cluster was contacted.',
    }),
    'openkubes.console.investigation-result/v1alpha5': Object.freeze({
      code: 'SYNTHETIC_FIXTURE',
      message: 'Synthetic fixture with local model-assisted analysis. The Console checks proposed claims against fixture evidence. No cluster was contacted.',
    }),
  }),
})
const packDigests = new Map([
  ['typed-pod-restarts', 'sha256:43d7df56be2e6123fc68476c65504f6295691cb9de2babb152d2f7b964f41fb4'],
  ['typed-pod-inconclusive', 'sha256:79ad2afa7f965437fdada79494e0a64b5ea7472819b498c9c4eb9f5f2ab17e23'],
])

function selectPack(packs) {
  const selected = new Map()
  for (const [id, digest] of packDigests) {
    const entry = packs.get(id)
    if (entry?.packDigest !== digest) throw new Error('Functional fixture pack identity differs.')
    selected.set(id, entry)
  }
  return selected
}

async function privateFile(file, limit) {
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size === 0 || info.size > limit) {
    throw new Error('Functional input files must be private regular files within size limits.')
  }
  return readFile(file)
}

export async function createFunctionalBff({ directory, port = 58676, privateRuntime, transport, timeoutMs, staticRoot = presentation.staticRoot,
  recorded = false, tenant = 'platform', workloadEvaluation } = {}) {
  const mock = !privateRuntime
  if (!['platform', 'tenant-b'].includes(tenant)) throw new Error('Unknown synthetic tenant.')
  if (mock ? (transport !== undefined || recorded) : (typeof transport !== 'function')) {
    throw new Error('Select the synthetic mock profile or the approved local profile.')
  }
  if (!directory || !isAbsolute(directory) || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 11434) {
    throw new Error('Specify a private absolute working directory and a valid loopback BFF port.')
  }
  const info = await lstat(directory)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('Functional workspace must be a private directory.')
  const databaseFile = join(directory, 'postgres-url')
  const database = new URL((await privateFile(databaseFile, 1024)).toString('utf8').trim())
  if (database.protocol !== 'postgresql:' || database.hostname !== '127.0.0.1' || !database.port
    || database.username !== 'okai_fixture' || !database.password || database.pathname !== '/okai_functional'
    || database.search || database.hash) throw new Error('Functional OKAI requires its dedicated loopback fixture database.')

  const tls = {
    cert: await privateFile(join(directory, 'certificate.pem'), 32_768),
    key: await privateFile(join(directory, 'tls-key.pem'), 32_768),
  }
  const env = {
    NODE_ENV: 'development', OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: String(port),
    OK_CONSOLE_ORIGIN: 'https://127.0.0.1:' + port,
    OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only', OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture',
    OK_CONSOLE_INVESTIGATION_PACKS_DIR: fileURLToPath(new URL(mock ? '../fixtures/' : '../fixtures/okai-local/', import.meta.url)),
    OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_POSTGRES_URL_FILE: databaseFile,
    OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true', OK_CONSOLE_POSTGRES_POOL_MAX: '4',
    OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'fixture',
    OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: join(directory, 'envelope.json'),
    OK_CONSOLE_ENVIRONMENT_ID: 'community-preview', OK_CONSOLE_TENANT_ID: tenant,
    OK_CONSOLE_SESSION_EPOCH: 'okai-functional-' + randomBytes(16).toString('hex'),
    OK_CONSOLE_AUTHORIZATION_REVISION: 'okai-functional-fixture',
  }
  await privateFile(env.OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE, 1024)
  const liveFixture = typeof workloadEvaluation === 'function'
  if (workloadEvaluation && (!mock || tenant !== 'platform' || process.env.OKAI_ADR021_URL
    || (liveFixture ? !process.env.OKAI_WP06_INTEGRATION_HELPER : process.env.OKAI_WP03_LOCAL_EVALUATION !== 'recorded'))) {
    throw new Error('Workload evaluation requires explicit opt-in on the isolated platform fixture.')
  }
  if (liveFixture) workloadEvaluation = await workloadEvaluation(Object.freeze({
    origin: env.OK_CONSOLE_ORIGIN, deploymentEpoch: env.OK_CONSOLE_SESSION_EPOCH,
  }))
  const investigateFixture = workloadEvaluation ? undefined : await createProfileBInvestigation({
    origin: process.env.OKAI_ADR021_URL, openapi: process.env.OKAI_ADR021_OPENAPI,
  })
  if (investigateFixture && (!mock || tenant !== 'platform')) {
    throw new Error('Profile B requires the public mock fixture and its platform tenant.')
  }
  const recordedSource = recorded ? await privateRuntime.createRecordedPodSource(directory) : undefined
  let runtime
  try {
    runtime = await createOkaiDevServer({
      env, tls,
      isolatedInvestigationTrial: {
        policy: mock ? 'fixture-read-only' : policy,
        selectPack: workloadEvaluation ? () => new Map() : mock ? (packs) => packs : selectPack,
        recordedSource, core: privateRuntime?.core, investigateFixture, workloadEvaluation,
        presentation: Object.freeze({ ...presentation, staticRoot, ...(investigateFixture && {
          startTimeoutMs: 5_000,
          fixtureNotice: Object.freeze({
            code: 'SYNTHETIC_FIXTURE',
            message: 'ADR-021 Profile B returned scoped references over loopback HTTP. The Console verifies Pod claims against the recorded fixture.',
          }),
        }), ...(workloadEvaluation && { startTimeoutMs: liveFixture ? 40_000 : 8_000, fixtureNotice: workloadEvaluation.notice }) }),
        direct: mock ? undefined : privateRuntime.createReasoning({ transport, timeoutMs }),
      },
    })
  } catch (error) {
    recordedSource?.close()
    throw error
  }
  return {
    ...runtime, origin: env.OK_CONSOLE_ORIGIN, certificate: tls.cert, closeRecorded: recordedSource?.close,
    issueFixtureSession: async (subject) => {
      const issued = await issueFixtureIdentity(runtime, env, subject)
      if (subject === undefined) workloadEvaluation?.bindSession(issued)
      const [session] = fixtureBrowserCookies(issued, env.OK_CONSOLE_ORIGIN)
      return { origin: env.OK_CONSOLE_ORIGIN, cookie: session.name + '=' + session.value, csrfToken: issued.csrfToken }
    },
  }
}

export async function listen(runtime) {
  runtime.server.listen(runtime.port, runtime.host)
  await once(runtime.server, 'listening')
}

export async function close(runtime) {
  runtime.server.closeAllConnections()
  if (runtime.server.listening) await new Promise((done) => runtime.server.close(done))
  try { await runtime.sessionRuntime.close() } finally { runtime.closeRecorded?.() }
}
