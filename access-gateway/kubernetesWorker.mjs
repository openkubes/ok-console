import { createDelegatedWorker, workerTls } from './delegatedWorker.mjs'

const env = process.env
const tls = await workerTls({ cert: env.OK_GATEWAY_WORKER_TLS_CERT_FILE,
  key: env.OK_GATEWAY_WORKER_TLS_KEY_FILE, ca: env.OK_GATEWAY_WORKER_CLIENT_CA_FILE })
const worker = await createDelegatedWorker(env.OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE, tls, env.OK_GATEWAY_WORKER_CLIENT_SHA256)
worker.listen(8792, '0.0.0.0')
process.once('SIGTERM', () => { worker.close(); worker.closeAllConnections() })
