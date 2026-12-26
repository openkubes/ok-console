// Git smart HTTP, protocol version 2, read-only: capability discovery, ls-refs and a depth-1 fetch of one commit.
// Works with GitHub, GitLab, Gitea and any git http-backend. No push, no other transports, no redirects.
import { lookup as dnsLookup } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { GitError } from './pack.mjs'

const AGENT = 'openkubes-console-git-connector/1'
const FLUSH = Buffer.from('0000')
const DELIM = Buffer.from('0001')

export const pktLine = (text) => {
  const body = Buffer.from(text)
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body])
}

// Splits a pkt-line stream: { data } | { flush } | { delim } | { end }.
export function* pktLines(buffer) {
  let pos = 0
  while (pos < buffer.length) {
    const length = Number.parseInt(buffer.toString('latin1', pos, pos + 4), 16)
    if (!/^[0-9a-f]{4}$/.test(buffer.toString('latin1', pos, pos + 4)) || length === 3 || (length > 3 && pos + length > buffer.length)) {
      throw new GitError('PROTOCOL', 'The Git server sent a malformed response.')
    }
    if (length === 0) yield { flush: true }
    else if (length === 1) yield { delim: true }
    else if (length === 2) yield { end: true }
    else yield { data: buffer.subarray(pos + 4, pos + length) }
    pos += length < 4 ? 4 : length
  }
}

const text = (data) => data.toString('utf8').replace(/\n$/, '')

// Loopback, link-local (cloud metadata) and unspecified addresses are never contacted. Private networks are allowed:
// self-hosted Git commonly lives there, and only a Super Admin registers a source.
const BLOCKED = new BlockList()
BLOCKED.addSubnet('127.0.0.0', 8, 'ipv4')
BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4')
BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4')
BLOCKED.addAddress('::1', 'ipv6')
BLOCKED.addAddress('::', 'ipv6')
BLOCKED.addSubnet('fe80::', 10, 'ipv6')
export const blockedAddress = (address) => {
  const family = isIP(address)
  if (!family) return true
  const mapped = family === 6 && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return BLOCKED.check(mapped[1], 'ipv4')
  return BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const guardedLookup = (hostname, options, callback) => dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
  if (error) return callback(error)
  const allowed = addresses.filter(entry => !blockedAddress(entry.address))
  if (!allowed.length) return callback(new GitError('ADDRESS_REFUSED', 'The Git server address is not allowed.'))
  if (options.all) return callback(null, allowed)
  return callback(null, allowed[0].address, allowed[0].family)
})

// Parses and checks a source URL. Credentials in the URL are refused; they belong in the sealed credential.
export function parseSourceUrl(value, { allowHttp = false } = {}) {
  let url
  try { url = new URL(value) } catch { throw new GitError('URL_INVALID', 'Enter a valid repository URL.') }
  if (!(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'))) throw new GitError('URL_INVALID', 'The repository URL must use HTTPS.')
  if (url.username || url.password) throw new GitError('URL_INVALID', 'Put credentials in the credential field, not in the URL.')
  if (url.search || url.hash) throw new GitError('URL_INVALID', 'The repository URL must not have a query or fragment.')
  if (value.length > 500) throw new GitError('URL_INVALID', 'The repository URL is too long.')
  return url.href.replace(/\/+$/, '')
}

export function createSmartHttpTransport({ allowHttp = false, allowLoopback = false, timeoutMs = 20000, maxResponseBytes = 64 * 1024 * 1024 } = {}) {
  function send({ url, method, headers, body, auth, ca, signal, limit = maxResponseBytes }) {
    const target = new URL(url)
    const secure = target.protocol === 'https:'
    if (!secure && !(allowHttp && target.protocol === 'http:')) throw new GitError('URL_INVALID', 'The repository URL must use HTTPS.')
    if (!allowLoopback && isIP(target.hostname.replace(/^\[|\]$/g, '')) && blockedAddress(target.hostname.replace(/^\[|\]$/g, ''))) {
      throw new GitError('ADDRESS_REFUSED', 'The Git server address is not allowed.')
    }
    return new Promise((resolve, reject) => {
      const options = {
        method,
        headers: {
          'User-Agent': AGENT,
          'Git-Protocol': 'version=2',
          ...(auth ? { Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.credential}`).toString('base64')}` } : {}),
          ...headers,
        },
        ...(allowLoopback ? {} : { lookup: guardedLookup }),
        ...(secure && ca ? { ca } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      }
      const req = (secure ? httpsRequest : httpRequest)(target, options, (response) => {
        const status = response.statusCode ?? 0
        if (status >= 300 && status < 400) {
          response.resume()
          return reject(new GitError('REDIRECT_REFUSED', 'The Git server redirected the request. Register the final repository URL.'))
        }
        if (status === 401 || status === 403) {
          response.resume()
          return reject(new GitError('AUTH_FAILED', auth ? 'The Git server refused the credential.' : 'The repository needs a credential.'))
        }
        if (status === 404) {
          response.resume()
          return reject(new GitError('NOT_FOUND', 'The repository was not found.'))
        }
        if (status !== 200) {
          response.resume()
          return reject(new GitError('UNAVAILABLE', `The Git server answered HTTP ${status}.`))
        }
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > limit) {
            req.destroy()
            reject(new GitError('TOO_LARGE', 'The repository is too large for the catalog.'))
          } else chunks.push(chunk)
        })
        response.on('end', () => resolve({ contentType: String(response.headers['content-type'] ?? ''), body: Buffer.concat(chunks) }))
        response.on('error', () => reject(new GitError('UNAVAILABLE', 'The Git server connection failed.')))
      })
      req.on('error', (error) => reject(error instanceof GitError ? error
        : error?.code === 'ABORT_ERR' || error?.name === 'AbortError' || error?.name === 'TimeoutError'
          ? new GitError('TIMEOUT', 'The Git server did not answer in time.')
          : /certificate|self[- ]signed|CERT_|UNABLE_TO_VERIFY/i.test(`${error?.code} ${error?.message}`)
            ? new GitError('TLS_FAILED', 'The Git server certificate is not trusted. Configure its CA.')
            : new GitError('UNAVAILABLE', 'The Git server is not reachable.')))
      req.end(body)
    })
  }

  async function capabilities(base, context) {
    const { body } = await send({ ...context, url: `${base}/info/refs?service=git-upload-pack`, method: 'GET', limit: 256 * 1024 })
    const lines = []
    for (const line of pktLines(body)) if (line.data) lines.push(text(line.data))
    const start = lines[0]?.startsWith('# service=') ? 1 : 0
    if (lines[start] !== 'version 2') throw new GitError('PROTOCOL', 'The Git server does not support Git protocol version 2.')
    const caps = lines.slice(start + 1)
    if (caps.some(cap => cap.startsWith('object-format=') && cap !== 'object-format=sha1')) {
      throw new GitError('PROTOCOL', 'SHA-256 repositories are not supported yet.')
    }
    if (!caps.includes('ls-refs') && !caps.some(cap => cap.startsWith('ls-refs='))) throw new GitError('PROTOCOL', 'The Git server cannot list refs.')
    const fetchCap = caps.find(cap => cap === 'fetch' || cap.startsWith('fetch='))
    if (!fetchCap || !(fetchCap.split('=')[1] ?? '').split(' ').includes('shallow')) throw new GitError('PROTOCOL', 'The Git server cannot send shallow fetches.')
    return caps
  }

  const command = (name, args) => Buffer.concat([pktLine(`command=${name}\n`), pktLine(`agent=${AGENT}\n`), DELIM,
    ...args.map(arg => pktLine(`${arg}\n`)), FLUSH])
  const post = (base, context, body, limit) => send({ ...context, url: `${base}/git-upload-pack`, method: 'POST', body, limit,
    headers: { 'Content-Type': 'application/x-git-upload-pack-request', Accept: 'application/x-git-upload-pack-result' } })

  // Branches, tags (annotated tags peeled to their commit) and HEAD: [{ name, id }].
  async function listRefs({ url, auth, ca, signal }) {
    const context = { auth, ca, signal }
    await capabilities(url, context)
    const { body } = await post(url, context, command('ls-refs', ['peel', 'symrefs', 'ref-prefix HEAD', 'ref-prefix refs/heads/', 'ref-prefix refs/tags/']), 4 * 1024 * 1024)
    const refs = []
    for (const line of pktLines(body)) {
      if (line.flush) break
      if (!line.data) continue
      const [id, name, ...attributes] = text(line.data).split(' ')
      if (!/^[0-9a-f]{40}$/.test(id) || !name) throw new GitError('PROTOCOL', 'The Git server sent a malformed ref.')
      const peeled = attributes.find(value => value.startsWith('peeled:'))?.slice(7)
      refs.push({ name, id: peeled && /^[0-9a-f]{40}$/.test(peeled) ? peeled : id })
      if (refs.length > 10000) throw new GitError('TOO_LARGE', 'The repository has too many refs.')
    }
    return refs
  }

  // The pack for one commit at depth 1: the commit, its trees and blobs.
  async function fetchCommit({ url, auth, ca, signal }, commit) {
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new GitError('REF_INVALID', 'Not a commit id.')
    const context = { auth, ca, signal }
    await capabilities(url, context)
    const { body } = await post(url, context, command('fetch', [`want ${commit}`, 'deepen 1', 'no-progress', 'ofs-delta', 'done']), maxResponseBytes)
    const pack = []
    let inPack = false
    for (const line of pktLines(body)) {
      if (!line.data) { if (line.flush && inPack) break; continue }
      if (!inPack) {
        const value = text(line.data)
        if (value.startsWith('ERR ')) throw new GitError('NOT_FOUND', 'The Git server refused the commit.')
        if (value === 'packfile') inPack = true
        continue
      }
      const band = line.data[0]
      if (band === 1) pack.push(line.data.subarray(1))
      else if (band === 3) throw new GitError('UNAVAILABLE', 'The Git server reported an error while sending the commit.')
    }
    if (!inPack) throw new GitError('NOT_FOUND', 'The Git server did not send the commit.')
    return Buffer.concat(pack)
  }

  return { listRefs, fetchCommit }
}
