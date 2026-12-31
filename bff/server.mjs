import { createLocalGatewayRuntime } from './accessGateway/runtime.mjs'
import { combineDecisions, createGatewayDecisions } from './security/kubernetesDecisions.mjs'
import { writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { createServer as createHttpsServer } from 'node:https'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { createConsoleBffHandler, prototypeAuthorizer } from './app.mjs'
import { resolveEnabledAddOns } from './addOns.mjs'
import { createObservedStateSource, createOk162SecondarySource } from './source.mjs'
import { createSessionRuntime } from './security/runtime.mjs'
import { createRuntimeHttpHandler } from './runtimeHttp.mjs'
import { authenticationMethods } from './installation.mjs'
import { readConsoleRelease } from './release.mjs'
import { createClusterDryRunHttpAdapter } from './adapters/createClusterDryRun.mjs'
import { loadBrandingDirectory } from './brandingRuntime.mjs'
import { DEPLOYMENT_POLICY_FIXTURE_READ_ONLY, DEPLOYMENT_POLICY_OBSERVED_READ_ONLY, canonicalLocalAccess, KUBERNETES_LOCAL_PROFILE, resolveDeploymentPolicy } from './deploymentPolicy.mjs'
import { loadInvestigationPacks } from './investigations/pack.mjs'
import { createInvestigationService } from './investigations/service.mjs'
import { loadObservedInvestigation } from './investigations/observed.mjs'
import { providerSettings } from './investigations/providerSettings.mjs'
import { loadLiveWorkloadEvaluation } from './investigations/liveWorkload.mjs'
import { createTlsPairReload, MIN_RELOADED_TLS_VERSION, TLS_RELOAD_INTERVAL_MS } from './tlsFiles.mjs'
import { expectedNames, requireInternalTls } from './internalTls.mjs'
import { createAppCatalogRuntime } from './appCatalog/runtime.mjs'
import { createGitConnector } from './gitConnector/connector.mjs'

const receiverIdentityMatches = (leaf, hostname) => isIP(hostname)
  ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never', wildcards: false })

export const createConsoleServer = async ({
  env = process.env,
  serverFactory,
  sessionRuntimeFactory = createSessionRuntime,
  sourceFactory = createObservedStateSource,
  runtimeHttpFactory = createRuntimeHttpHandler,
  dryRunFactory = createClusterDryRunHttpAdapter,
  brandingLoader = loadBrandingDirectory,
  investigationPackLoader = loadInvestigationPacks,
  fixtureInvestigations = false,
  isolatedInvestigationTrial,
  sourceFailureLog = (line) => console.log(line),
} = {}) => {
  const host = env.OK_CONSOLE_BFF_HOST ?? '127.0.0.1'
  const port = Number.parseInt(env.OK_CONSOLE_BFF_PORT ?? '8787', 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('OK_CONSOLE_BFF_PORT must be an integer between 1 and 65535.')
  }

  // Both fail closed before anything listens. They are independent: branding never decides permissions.
  const basePolicy = resolveDeploymentPolicy(env)
  // Add-ons enabled for this installation (Helm/GitOps); an unknown or repeated id refuses startup.
  const enabledAddOns = resolveEnabledAddOns(env)
  if (isolatedInvestigationTrial && (!fixtureInvestigations || basePolicy?.name !== DEPLOYMENT_POLICY_FIXTURE_READ_ONLY
    || env.OK_CONSOLE_OBSERVED_STATE_URL !== undefined)) {
    throw new Error('A local investigation composition requires the isolated fixture entry point.')
  }
  const liveWorkload = await loadLiveWorkloadEvaluation(env)
  if (liveWorkload && (fixtureInvestigations || basePolicy?.name === DEPLOYMENT_POLICY_FIXTURE_READ_ONLY)) {
    throw new Error('WP04b cannot use the fixture deployment policy')
  }
  const product = env.OK_CONSOLE_OKAI_ENABLED === 'true'
  if (product && (fixtureInvestigations || liveWorkload || basePolicy?.name === DEPLOYMENT_POLICY_FIXTURE_READ_ONLY)) throw new Error('Incompatible OKAI modes')
  const deploymentPolicy = product ? Object.freeze({ ...(basePolicy ?? { name: 'default', clusterLifecycle: true }), observedOkai: true }) : isolatedInvestigationTrial
    ? Object.freeze({ ...basePolicy, name: isolatedInvestigationTrial.policy })
    : liveWorkload ? Object.freeze({ ...(basePolicy ?? { name: 'default', clusterLifecycle: true }), liveWorkloadPilot: true }) : basePolicy
  const packsDir = env.OK_CONSOLE_INVESTIGATION_PACKS_DIR
  if (fixtureInvestigations) {
    if (!['development', 'test'].includes(env.NODE_ENV) || host !== '127.0.0.1'
      || env.OK_CONSOLE_ORIGIN !== new URL(`https://127.0.0.1:${port}`).origin
      || basePolicy?.name !== DEPLOYMENT_POLICY_FIXTURE_READ_ONLY
      || env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'fixture' || env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres'
      || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true' || env.OK_CONSOLE_OIDC_ENABLED === 'true'
      || env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true'
      || (env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled') !== 'disabled'
      || env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true'
      || env.OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED === 'true'
      || !packsDir || !serverFactory) {
      throw new Error('Fixture investigations require the isolated HTTPS loopback development entry point, a compatible fixture policy and local PostgreSQL sessions.')
    }
  } else if (packsDir !== undefined) {
    throw new Error('Fixture investigations are unavailable from the standard Console entry point.')
  }
  const direct = isolatedInvestigationTrial?.direct
  const branding = await brandingLoader(env.OK_CONSOLE_BRANDING_DIR)
  const loadedPacks = fixtureInvestigations ? await investigationPackLoader(packsDir, undefined, isolatedInvestigationTrial?.core?.validateTypedFixturePack) : null
  const investigationPacks = isolatedInvestigationTrial ? isolatedInvestigationTrial.selectPack(loadedPacks) : loadedPacks
  let investigationService = investigationPacks ? createInvestigationService({ packs: investigationPacks, direct, admitStart: isolatedInvestigationTrial?.admitStart,
    presentation: isolatedInvestigationTrial?.presentation, recordedSource: isolatedInvestigationTrial?.recordedSource,
    core: isolatedInvestigationTrial?.core, investigateFixture: isolatedInvestigationTrial?.investigateFixture,
    workloadEvaluation: isolatedInvestigationTrial?.workloadEvaluation }) : liveWorkload
    ? createInvestigationService({ packs: new Map(), workloadEvaluation: liveWorkload, presentation: { startTimeoutMs: 42_000, fixtureNotice: liveWorkload.notice } })
    : null
  const ok162Source = createOk162SecondarySource(env)
  let observedStateSource
  const sessionRuntime = await sessionRuntimeFactory({ env, fixtureOidcSessions: fixtureInvestigations,
    readCatalogue: () => observedStateSource.readSnapshot() })
  if (product) {
    try {
      const providers = providerSettings({ env, ...sessionRuntime.okai })
      investigationService = await loadObservedInvestigation(env, opts => observedStateSource.readSnapshot(opts), providers)
    } catch (error) {
      await sessionRuntime.close?.()
      throw error
    }
  }
  if ((product || fixtureInvestigations || liveWorkload) && (!investigationService || sessionRuntime.mode !== 'postgres'
    || sessionRuntime.prototypeEnabled || typeof sessionRuntime.investigationAuthorizer !== 'function'
    || sessionRuntime.expectedOrigin !== env.OK_CONSOLE_ORIGIN)) {
    await sessionRuntime.close?.()
    throw new Error('Investigations require the validated session runtime.')
  }
  const dryRunExecutor = env.OK_CONSOLE_DRY_RUN_URL
    ? dryRunFactory({ url: env.OK_CONSOLE_DRY_RUN_URL })
    : null
  let skillsHandler = null
  // One read-only Git connector (one snapshot cache, one fetch queue) for the App Catalog and GitOps and Skills.
  const gitConnector = enabledAddOns.includes('app-catalog') ? createGitConnector() : null
  try {
    observedStateSource = sourceFactory(env)
    if (env.OK_CONSOLE_SKILL_QUALIFICATION && enabledAddOns.includes('app-catalog')) {
      const { createSkillsRuntime } = await import('./skills/runtime.mjs')
      skillsHandler = createSkillsRuntime({ env, sessionRuntime, source: observedStateSource, connector: gitConnector })
    }
  } catch (error) {
    await sessionRuntime.close?.()
    throw error
  }
  let gatewayRuntime
  const apiHandler = createConsoleBffHandler({
    skillsHandler,
    source: observedStateSource,
    ok162Source,
    enrollment: sessionRuntime.enrollment,
    kubeconfig: sessionRuntime.kubeconfig,
    ...(sessionRuntime.assignments ? { assignments: sessionRuntime.assignments } : {}),
    // R1: native decisions (LocalSubjectAccessReview) plus the Local Gateway's own SelfSubjectAccessReview, resolved lazily
    // because the Gateway runtime starts later. Without either source, the app default denies.
    ...(sessionRuntime.decisions || sessionRuntime.localGateway ? { decisions: combineDecisions(
      sessionRuntime.decisions ?? (async () => () => false),
      createGatewayDecisions({ ready: clusterId => gatewayRuntime?.available(clusterId) === true, review: (entry, key) => gatewayRuntime?.review(entry, key) ?? false }),
    ) } : {}),
    kubeconfigAudit: (event) => {
      const line = Buffer.from(JSON.stringify(event) + '\n')
      if (writeSync(process.stdout.fd, line) !== line.length) throw new Error('Kubeconfig audit write failed.')
    },
    ...(sessionRuntime.prototypeEnabled ? { authorizer: prototypeAuthorizer } : {}),
    ...(sessionRuntime.authorizer ? { authorizer: sessionRuntime.authorizer } : {}),
    sessionStore: sessionRuntime.sessionStore,
    expectedOrigin: sessionRuntime.expectedOrigin,
    oidcHandler: sessionRuntime.oidcHandler,
    localAccessHandler: sessionRuntime.localAccessHandler,
    nativeAccessHandler: sessionRuntime.nativeAccessHandler,
    authenticationAudit: sessionRuntime.authenticationAudit,
    localIdentityHandler: sessionRuntime.localIdentityHandler,
    securitySettingsHandler: sessionRuntime.securitySettingsHandler,
    platformSettingsHandler: sessionRuntime.platformSettingsHandler ?? null,
    platformSettings: sessionRuntime.platformSettings ?? null,
    appCatalogHandler: enabledAddOns.includes('app-catalog') ? createAppCatalogRuntime({ sessionRuntime, authorizer: prototypeAuthorizer, connector: gitConnector }) : null,
    enableFailureInjection: env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true',
    dryRunExecutor,
    investigationService,
    investigationAuthorizer: sessionRuntime.investigationAuthorizer,
    // v1.2.7 visibility.all: the UID pin (enforced by the openkubes source adapter) verifies the Local Cluster record.
    localPrimaryPinned: env.OK_CONSOLE_OBSERVED_STATE_MODE === 'openkubes' && Boolean(env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID),
    sourceFailureObserver: sourceFailureLog,
    requestObserver: ({ stage, method, pathname, correlationId }) => {
      console.log(`${method} ${pathname} · ${correlationId} stage=${stage}`)
    },
  })
  let factory = serverFactory ?? createServer
  let outboundServer
  const outbound = sessionRuntime.enrollment?.outbound
  const kubernetesLocal = env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true' && env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE
  if (env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true' || basePolicy?.enrollment || basePolicy?.name === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY) {
    const tlsFile = async (name) => {
      if (!env[name]?.startsWith('/')) throw new Error('Local HTTPS requires absolute certificate/key paths.')
      const bytes = await readFile(env[name])
      if (!bytes.length || bytes.length > 65536) throw new Error('Invalid local HTTPS material.')
      return bytes
    }
    const prefix = kubernetesLocal && !canonicalLocalAccess(env) ? 'OK_CONSOLE_K8S_DEV_CONSOLE_TLS' : 'OK_CONSOLE_LOCAL_TLS'
    const certificateFile = `${prefix}_CERT_FILE`
    const privateKeyFile = `${prefix}_KEY_FILE`
    const tls = { cert: await tlsFile(certificateFile), key: await tlsFile(privateKeyFile), minVersion: 'TLSv1.2' }
    // The chart's internal PKI (retained across upgrades): never serve a leaf that fails its key, dates or chain.
    if (prefix === 'OK_CONSOLE_LOCAL_TLS' && env.OK_CONSOLE_LOCAL_TLS_CA_FILE) {
      try {
        requireInternalTls({ ...tls, ca: await tlsFile('OK_CONSOLE_LOCAL_TLS_CA_FILE'), ...expectedNames(env.OK_CONSOLE_INTERNAL_TLS_NAMES) })
      } catch (error) {
        await sessionRuntime.close?.()
        throw error
      }
    }
    if (outbound) {
      const leaf = new X509Certificate(tls.cert)
      const hostname = outbound.url.hostname.replace(/^\[|\]$/g, '')
      if (outbound.listenPort === port || !receiverIdentityMatches(leaf, hostname)) {
        await sessionRuntime.close?.()
        throw new Error('The outbound observation receiver requires a separate TLS port and an exact server certificate identity.')
      }
      // The receiver checks the peer's TLS-proven key against the Console enrollment, never forwarding headers.
      const receiver = createHttpsServer({ ...tls, minVersion: MIN_RELOADED_TLS_VERSION, requestCert: true, rejectUnauthorized: false,
        requestTimeout: 10_000, headersTimeout: 5_000 }, outbound.receive)
      receiver.maxConnections = 64
      const reload = createTlsPairReload({
        certificateFile: env[certificateFile], privateKeyFile: env[privateKeyFile],
        matchesIdentity: (candidate) => receiverIdentityMatches(candidate, hostname),
        publish: (pair) => receiver.setSecureContext(pair),
        warning: 'Outbound receiver TLS reload failed; keeping the last good material.',
      })
      let timer
      receiver.on('listening', () => { timer = setInterval(reload, TLS_RELOAD_INTERVAL_MS).unref() })
      receiver.on('close', () => clearInterval(timer))
      outboundServer = receiver
    }
    if (sessionRuntime.localGateway) {
      gatewayRuntime = createLocalGatewayRuntime({ load: sessionRuntime.localGateway, tls, host, port,
        outboundPort: outbound?.listenPort, expectedOrigin: sessionRuntime.expectedOrigin, env })
    }
    // The browser client certificate is requested only under client-cert assurance. The password-single-operator
    // mode authenticates with the Local password + server-side session, so the console serves plain server TLS.
    const consoleTls = (kubernetesLocal && env.OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE !== 'password-single-operator')
      ? { ...tls, requestCert: true,
          rejectUnauthorized: false, ca: await tlsFile('OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE') }
      : tls
    factory = serverFactory ?? ((handler) => createHttpsServer(consoleTls, handler))
  }
  if (outbound && !outboundServer) throw new Error('Outbound observations require TLS.')
  const server = factory(runtimeHttpFactory({ apiHandler, skills: Boolean(skillsHandler),
    staticRoot: isolatedInvestigationTrial?.presentation?.staticRoot,
    localGatewayBrowser: gatewayRuntime?.browser, kubeconfigEnabled: Boolean(sessionRuntime.kubeconfig), readiness: sessionRuntime.ready, brandingAssets: branding?.assets ?? null, brandingDocument: branding?.branding ?? null, deploymentPolicy, addOns: enabledAddOns,
    authentication: authenticationMethods(env), release: await readConsoleRelease() }))
  return { server, outboundServer, gatewayRuntime, outboundPort: outbound?.listenPort, sessionRuntime, host, port, branding: branding?.branding ?? null, deploymentPolicy, investigationScenarios: investigationPacks ? [...investigationPacks.keys()] : [], sourceMode: env.OK_CONSOLE_OBSERVED_STATE_MODE ?? 'fixture' }
}

const startConsoleServer = async () => {
  const runtime = await createConsoleServer()
  const { server, outboundServer, gatewayRuntime, outboundPort, sessionRuntime, host, port, sourceMode, branding, deploymentPolicy } = runtime
  outboundServer?.listen(outboundPort, host)
  const https = process.env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true' || deploymentPolicy?.enrollment || deploymentPolicy?.name === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY
  server.listen(port, host, () => {
    console.log(`OpenKubes Console runtime listening on ${https ? 'https' : 'http'}://${host}:${port}`)
    console.log(`Observed-state source: ${sourceMode}`)
    console.log(`Failure injection: ${process.env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true' ? 'enabled' : 'disabled'}`)
    console.log(`Session store: ${sessionRuntime.mode}`)
    console.log(`Deployment policy: ${deploymentPolicy?.name ?? 'default'}`)
    console.log(`Fixture investigations: ${runtime.investigationScenarios.length ? runtime.investigationScenarios.join(', ') : 'not configured'}`)
    console.log(`Branding: ${branding ? `${branding.productName} (OK_CONSOLE_BRANDING_DIR)` : 'built-in default'}`)
  })

  gatewayRuntime?.start()

  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    outboundServer?.close()
    void gatewayRuntime?.close()
    server.close((error) => {
      if (error) {
        console.error(error)
        process.exitCode = 1
      }
      sessionRuntime.close()
        .catch((closeError) => {
          console.error(closeError)
          process.exitCode = 1
        })
        .finally(() => console.log(`OpenKubes Console BFF stopped after ${signal}.`))
    })
  }

  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startConsoleServer()
}
