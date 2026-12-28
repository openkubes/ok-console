#!/usr/bin/env node
// App Catalog M2 G3 lab: one HTTPS server for the fixtures built by fixtures.mjs (test data only).
//   /catalog.git/…               Git smart HTTP (git http-backend), read-only
//   /charts/…                    HTTPS chart repository (index.yaml, archives); /charts/redirect/… points to another host
//   /v2/…                        OCI distribution reads (manifests, blobs), anonymous; /v2/ answers 200
// Usage: node server.mjs --root <fixtures dir> --cert <server.crt> --key <server.key> [--port 8443]
// The server certificate and key are lab material generated per run; they are never committed or copied to evidence.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { join, normalize } from 'node:path'

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => item.startsWith('--') ? [...pairs, [item.slice(2), all[index + 1]]] : pairs, []))
for (const key of ['root', 'cert', 'key']) if (!args[key]) throw new Error(`--${key} is required`)
const ROOT = args.root
const log = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }))

function staticFile(res, base, relative, type) {
  const path = normalize(join(base, relative))
  if (!path.startsWith(base) || !existsSync(path) || !statSync(path).isFile()) return res.writeHead(404).end()
  const body = readFileSync(path)
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, ...(type.includes('oci') || type.includes('helm') ? { 'Docker-Content-Digest': relative.split('/').pop() } : {}) }).end(body)
}

function git(req, res, url) {
  const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_PROJECT_ROOT: ROOT, GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, REMOTE_ADDR: req.socket.remoteAddress ?? '',
    CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_GIT_PROTOCOL: req.headers['git-protocol'] ?? '' } })
  req.pipe(child.stdin)
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.on('close', () => {
    const output = Buffer.concat(chunks)
    const split = output.indexOf('\r\n\r\n')
    const headers = {}
    let status = 200
    for (const line of output.subarray(0, split).toString('latin1').split('\r\n')) {
      const [key, ...value] = line.split(':')
      if (key.toLowerCase() === 'status') status = Number.parseInt(value.join(':'), 10)
      else if (key) headers[key] = value.join(':').trim()
    }
    res.writeHead(status, headers).end(output.subarray(split + 4))
  })
}

const server = createServer({ cert: readFileSync(args.cert), key: readFileSync(args.key) }, (req, res) => {
  const url = new URL(req.url, 'https://fixture')
  log({ method: req.method, path: url.pathname })
  if (url.pathname.startsWith('/catalog.git/')) {
    // Read-only: receive-pack (push) is refused.
    if (url.pathname.endsWith('/git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack') return res.writeHead(403).end()
    return git(req, res, url)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
  if (url.pathname.startsWith('/charts/')) {
    const relative = url.pathname.slice('/charts/'.length)
    return staticFile(res, join(ROOT, 'charts'), relative, relative.endsWith('.yaml') ? 'application/yaml' : 'application/gzip')
  }
  if (url.pathname === '/v2/' || url.pathname === '/v2') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  const oci = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname)
  if (oci) {
    return staticFile(res, join(ROOT, 'oci'), `${oci[1]}/${oci[2]}/${oci[3]}`, oci[2] === 'manifests' ? 'application/vnd.oci.image.manifest.v1+json' : 'application/octet-stream')
  }
  res.writeHead(404).end()
})
server.listen(Number(args.port ?? 8443), '0.0.0.0', () => log({ event: 'listening', port: server.address().port }))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)))
