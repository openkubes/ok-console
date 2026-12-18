import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:https'
import { loadAccessProfile } from './profile.mjs'
import { readTarget } from './target.mjs'
import { upstreamPath } from './operations.mjs'

const VERSION = { kind: 'discovery', resource: '/version' }
const INCARNATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export async function workerTls({ ca, cert, key }) {
  const read = async file => {
    if (!file?.startsWith('/')) throw new Error('The worker requires absolute TLS material paths.')
    const bytes = await readFile(file)
    if (!bytes.length || bytes.length > 65_536) throw new Error('Invalid worker TLS material.')
    return bytes
  }
  return { ca: await read(ca), cert: await read(cert), key: await read(key), minVersion: 'TLSv1.3' }
}

async function parseBody(message, limit) {
  const chunks = []
  let length = 0
  for await (const chunk of message) {
    length += chunk.length
    if (length > limit) throw new Error('Worker message exceeded its size limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function createDelegatedWorker(profileFile, tls, expectedClientPin) {
  if (!/^[a-f0-9]{64}$/.test(expectedClientPin ?? '')) throw new Error('The worker requires a pinned Console client certificate.')
  const profile = await loadAccessProfile(profileFile)
  const incarnation = randomUUID()
  const server = createServer({ ...tls, requestCert: true, rejectUnauthorized: true,
    requestTimeout: 5000, headersTimeout: 3500, maxHeaderSize: 4096 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/read' || req.headers['content-type'] !== 'application/json' ||
        req.headers['x-profile-revision'] !== profile.revision ||
        !req.socket.authorized ||
        req.socket.getPeerCertificate()?.fingerprint256?.replaceAll(':', '').toLowerCase() !== expectedClientPin) {
      res.writeHead(403, { Connection: 'close' }).end()
      return
    }
    try {
      const operation = await parseBody(req, 5000)
      if (!upstreamPath(operation, profile.namespace)) throw new Error('Invalid worker operation.')
      const result = await readTarget(profile, operation)
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Worker-Incarnation': incarnation }).end(JSON.stringify(result))
    } catch {
      res.writeHead(503, { Connection: 'close' }).end()
    }
  })
  server.maxConnections = 12
  return server
}

export async function connectDelegatedWorker(env, revision, onUnavailable) {
  const endpoint = URL.parse(env.OK_CONSOLE_GATEWAY_WORKER_URL ?? '')
  if (endpoint?.protocol !== 'https:' || endpoint.origin !== env.OK_CONSOLE_GATEWAY_WORKER_URL) {
    throw new Error('The worker requires an exact HTTPS origin.')
  }
  const tls = await workerTls({ ca: env.OK_CONSOLE_GATEWAY_WORKER_CA_FILE,
    cert: env.OK_CONSOLE_GATEWAY_WORKER_CLIENT_CERT_FILE, key: env.OK_CONSOLE_GATEWAY_WORKER_CLIENT_KEY_FILE })
  let incarnation
  let closed = false
  let pending = 0
  const read = async (operation, limit) => {
    if (closed || pending >= limit) throw new Error('The worker is unavailable.')
    pending++
    try {
      const serialized = Buffer.from(JSON.stringify(operation))
      return await new Promise((resolve, reject) => {
        const upstream = request(endpoint, { ...tls, path: '/read', method: 'POST', agent: false, rejectUnauthorized: true,
          signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json',
            'Content-Length': serialized.byteLength, 'X-Profile-Revision': revision } }, async response => {
          try {
            const observed = response.headers['x-worker-incarnation']
            if (response.statusCode !== 200 || !INCARNATION.test(observed ?? '') || (incarnation && incarnation !== observed)) {
              response.destroy()
              throw new Error('The worker activation ended.')
            }
            incarnation ??= observed
            const result = await parseBody(response, 4 * 1024 * 1024 + 4096)
            if (closed || !Number.isInteger(result?.status)) throw new Error('Invalid worker response.')
            resolve(result)
          } catch (error) { reject(error) }
        })
        upstream.once('error', reject)
        upstream.end(serialized)
      })
    } catch (error) {
      if (!closed) {
        closed = true
        onUnavailable()
      }
      throw error
    } finally { pending-- }
  }
  return { alive: () => !closed, close: async () => { closed = true },
    read: operation => read(operation, 8), probe: () => read(VERSION, 9) }
}
