import { createAccessGateway } from '../access-gateway/http.mjs'
import { startTargetWorker } from '../access-gateway/worker.mjs'
import { writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { createServer as createHttpsServer } from 'node:https'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { createConsoleBffHandler, prototypeAuthorizer } from './app.mjs'
import { createObservedStateSource, createOk162SecondarySource } from './source.mjs'
import { createSessionRuntime } from './security/runtime.mjs'
import { createRuntimeHttpHandler } from './runtimeHttp.mjs'
import { createClusterDryRunHttpAdapter } from './adapters/createClusterDryRun.mjs'
import { loadBrandingDirectory } from './brandingRuntime.mjs'
import { DEPLOYMENT_POLICY_FIXTURE_READ_ONLY, DEPLOYMENT_POLICY_OBSERVED_READ_ONLY, resolveDeploymentPolicy } from './deploymentPolicy.mjs'
import { loadInvestigationPacks } from './investigations/pack.mjs'
import { createInvestigationService } from './investigations/service.mjs'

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
  if (isolatedInvestigationTrial && (!fixtureInvestigations || basePolicy?.name !== DEPLOYMENT_POLICY_FIXTURE_READ_ONLY
    || env.OK_CONSOLE_OBSERVED_STATE_URL !== undefined)) {
    throw new Error('A local investigation composition requires the isolated fixture entry point.')
  }
  const deploymentPolicy = isolatedInvestigationTrial
    ? Object.freeze({ ...basePolicy, name: isolatedInvestigationTrial.policy })
    : basePolicy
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
  const investigationService = investigationPacks ? createInvestigationService({ packs: investigationPacks, direct, admitStart: isolatedInvestigationTrial?.admitStart,
    presentation: isolatedInvestigationTrial?.presentation, recordedSource: isolatedInvestigationTrial?.recordedSource,
    core: isolatedInvestigationTrial?.core }) : null
  const ok162Source = createOk162SecondarySource(env)
  let observedStateSource
  const sessionRuntime = await sessionRuntimeFactory({ env, fixtureOidcSessions: fixtureInvestigations,
    readCatalogue: () => observedStateSource.readSnapshot() })
  if (fixtureInvestigations && (!investigationService || sessionRuntime.mode !== 'postgres'
    || sessionRuntime.prototypeEnabled || typeof sessionRuntime.investigationAuthorizer !== 'function'
    || sessionRuntime.expectedOrigin !== env.OK_CONSOLE_ORIGIN)) {
    await sessionRuntime.close?.()
    throw new Error('Fixture investigations require the validated development session runtime.')
  }
  const dryRunExecutor = env.OK_CONSOLE_DRY_RUN_URL
    ? dryRunFactory({ url: env.OK_CONSOLE_DRY_RUN_URL })
    : null
  try { observedStateSource = sourceFactory(env) }
  catch (error) {
    await sessionRuntime.close?.()
    throw error
  }
  const apiHandler = createConsoleBffHandler({
    source: observedStateSource,
    ok162Source,
    enrollment: sessionRuntime.enrollment,
    kubeconfig: sessionRuntime.kubeconfig,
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
    authenticationAudit: sessionRuntime.authenticationAudit,
    localIdentityHandler: sessionRuntime.localIdentityHandler,
    enableFailureInjection: env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true',
    dryRunExecutor,
    investigationService,
    investigationAuthorizer: sessionRuntime.investigationAuthorizer,
    sourceFailureObserver: sourceFailureLog,
    requestObserver: ({ stage, method, pathname, correlationId }) => {
      console.log(`${method} ${pathname} · ${correlationId} stage=${stage}`)
    },
  })
  let factory = serverFactory ?? createServer
  let outboundServer
  let gatewayRuntime
  const outbound = sessionRuntime.enrollment?.outbound
  if (env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true' || basePolicy?.enrollment || basePolicy?.name === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY) {
    const tlsFile = async (name) => {
      if (!env[name]?.startsWith('/')) throw new Error('Local HTTPS requires absolute certificate/key paths.')
      const bytes = await readFile(env[name])
      if (!bytes.length || bytes.length > 65536) throw new Error('Invalid local HTTPS material.')
      return bytes
    }
    const tls = { cert: await tlsFile('OK_CONSOLE_LOCAL_TLS_CERT_FILE'), key: await tlsFile('OK_CONSOLE_LOCAL_TLS_KEY_FILE'), minVersion: 'TLSv1.2' }
    if (outbound) {
      const leaf = new X509Certificate(tls.cert)
      const hostname = outbound.url.hostname.replace(/^\[|\]$/g, '')
      if (outbound.listenPort === port || !(isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never', wildcards: false }))) {
        await sessionRuntime.close?.()
        throw new Error('The outbound observation receiver requires a separate TLS port and an exact server certificate identity.')
      }
      // The receiver checks the peer's TLS-proven key against the Console enrollment, never forwarding headers.
      outboundServer = createHttpsServer({ ...tls, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false,
        requestTimeout: 10_000, headersTimeout: 5_000 }, outbound.receive)
      outboundServer.maxConnections = 64
    }
    const gateway = sessionRuntime.localGateway
    if (gateway) {
      try {
        const configuredPort = env.OK_CONSOLE_LOCAL_GATEWAY_PORT
        const listenPort = Number(configuredPort)
        if (!/^[1-9][0-9]{3,4}$/.test(configuredPort ?? '') || listenPort < 1024 || listenPort > 65535 ||
            listenPort === port || listenPort === outbound?.listenPort) throw new Error('The Local access gateway requires a distinct TLS port.')
        const publicUrl = new URL(sessionRuntime.expectedOrigin)
        publicUrl.port = String(listenPort)
        const serverCa = await tlsFile('OK_CONSOLE_LOCAL_GATEWAY_CA_FILE')
        for (const pem of serverCa.toString().trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)) {
          if (!new X509Certificate(pem).ca || !/^-----BEGIN CERTIFICATE-----\r?\n(?:[a-zA-Z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/.test(pem)) {
            throw new Error('The Local access gateway requires public CA certificates.')
          }
        }
        const target = await startTargetWorker(gateway.file, gateway.profile.revision)
        const listener = createHttpsServer({ ...tls, requestTimeout: 5000, headersTimeout: 3500, maxHeaderSize: 8192 },
          createAccessGateway({ profile: gateway.profile, authorize: gateway.authorize, audit: gateway.audit, target }))
        listener.maxConnections = 32
        listener.on('close', () => { void target.close() })
        gatewayRuntime = { listener, port: listenPort, close: target.close,
          browser: (request, response) => gateway.browserHandler({ request, response, publicOrigin: publicUrl.origin, serverCa: serverCa.toString('base64') }),
        }
      } catch (error) {
        await sessionRuntime.close?.()
        throw error
      }
    }
    factory = serverFactory ?? ((handler) => createHttpsServer(tls, handler))
  }
  if (outbound && !outboundServer) throw new Error('Outbound observations require TLS.')
  const server = factory(runtimeHttpFactory({ apiHandler,
    staticRoot: isolatedInvestigationTrial?.presentation?.staticRoot,
    localGatewayBrowser: gatewayRuntime?.browser, kubeconfigEnabled: Boolean(sessionRuntime.kubeconfig), readiness: sessionRuntime.ready, brandingAssets: branding?.assets ?? null, brandingDocument: branding?.branding ?? null, deploymentPolicy }))
  return { server, outboundServer, gatewayRuntime, outboundPort: outbound?.listenPort, sessionRuntime, host, port, branding: branding?.branding ?? null, deploymentPolicy, investigationScenarios: investigationPacks ? [...investigationPacks.keys()] : [], sourceMode: env.OK_CONSOLE_OBSERVED_STATE_MODE ?? 'fixture' }
}

const startConsoleServer = async () => {
  const runtime = await createConsoleServer()
  const { server, outboundServer, gatewayRuntime, outboundPort, sessionRuntime, host, port, sourceMode, branding, deploymentPolicy } = runtime
  if (gatewayRuntime) {
    try {
      await new Promise((resolveListen, rejectListen) => {
        gatewayRuntime.listener.once('error', rejectListen)
        gatewayRuntime.listener.listen(gatewayRuntime.port, host, resolveListen)
      })
    } catch (error) {
      await gatewayRuntime.close()
      await sessionRuntime.close()
      throw error
    }
  }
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

  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    outboundServer?.close()
    gatewayRuntime?.listener.close()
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
