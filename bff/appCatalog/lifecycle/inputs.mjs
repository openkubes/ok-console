// App Catalog M2 §4: immutable inputs from Git and digest-pinned external charts. Everything here is credential-free
// towards Kubernetes. Git reads go through the M1 Git Connector; external charts through the BFF's own bounded HTTPS
// client: the contract's host only (no redirect to another host), at most 10 MiB, anonymous only, verified by digest.
// Archives are extracted with bounds: regular files and directories only, no absolute paths, `..`, links or devices, at
// most 1,000 entries and 20 MiB expanded.
import { createHash } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { gunzipSync } from 'node:zlib'
import yaml from 'js-yaml'

export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024
export const MAX_ARCHIVE_ENTRIES = 1000
export const MAX_EXPANDED_BYTES = 20 * 1024 * 1024
const MAX_VALUES_BYTES = 256 * 1024
const HELM_LAYER = 'application/vnd.cncf.helm.chart.content.v1.tar+gzip'

export class InputError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'InputError'
    this.code = code
  }
}

const hex = (data) => createHash('sha256').update(data).digest('hex')
export const sha256Of = (data) => `sha256:${hex(data)}`
const safePath = (path) => typeof path === 'string' && path.length > 0 && path.length <= 512 && !path.startsWith('/') &&
  !path.split('/').some(part => part === '..' || part === '.' || part === '') && !/[\0\\]/.test(path)

// ---- tar.gz ---------------------------------------------------------------------------------------------------------
const field = (block, start, length) => {
  const end = block.indexOf(0, start)
  return block.toString('utf8', start, end === -1 || end > start + length ? start + length : end)
}
const octal = (block, start, length) => {
  const text = field(block, start, length).trim()
  if (!/^[0-7]*$/.test(text)) throw new InputError('ARCHIVE_INVALID', 'The chart archive has an invalid header.')
  return text ? parseInt(text, 8) : 0
}

// Reads a gzip-compressed tar archive into Map<path, Buffer>. Directories are implied; PAX path records are honoured;
// every other entry type is refused.
export function readTarGz(archive, { maxEntries = MAX_ARCHIVE_ENTRIES, maxBytes = MAX_EXPANDED_BYTES } = {}) {
  let tar
  try { tar = gunzipSync(archive, { maxOutputLength: maxBytes + 1024 * 1024 }) } catch {
    throw new InputError('ARCHIVE_INVALID', 'The chart archive is not a valid gzip file or is too large when expanded.')
  }
  const files = new Map()
  let offset = 0
  let entries = 0
  let expanded = 0
  let paxPath
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512)
    if (block.every(byte => byte === 0)) break
    const size = octal(block, 124, 12)
    const type = String.fromCharCode(block[156] || 48)
    const body = offset + 512
    if (body + size > tar.length) throw new InputError('ARCHIVE_INVALID', 'The chart archive is truncated.')
    offset = body + Math.ceil(size / 512) * 512
    if (++entries > maxEntries) throw new InputError('ARCHIVE_TOO_LARGE', `The chart archive has more than ${maxEntries} entries.`)
    if (type === 'x') {
      const records = tar.toString('utf8', body, body + size)
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(records)?.[1]
      continue
    }
    if (type === 'g') continue
    const prefix = field(block, 345, 155)
    const name = paxPath ?? (prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100))
    paxPath = undefined
    const path = name.replace(/^\.\//, '').replace(/\/$/, '')
    if (type === '5') {
      if (path && !safePath(path)) throw new InputError('ARCHIVE_PATH', `The chart archive contains the unsafe path ${JSON.stringify(name)}.`)
      continue
    }
    if (type !== '0') throw new InputError('ARCHIVE_ENTRY', `The chart archive contains a link or special file (${JSON.stringify(name)}).`)
    if (!safePath(path)) throw new InputError('ARCHIVE_PATH', `The chart archive contains the unsafe path ${JSON.stringify(name)}.`)
    expanded += size
    if (expanded > maxBytes) throw new InputError('ARCHIVE_TOO_LARGE', 'The chart archive is larger than 20 MiB when expanded.')
    if (files.has(path)) throw new InputError('ARCHIVE_INVALID', `The chart archive contains ${path} twice.`)
    files.set(path, Buffer.from(tar.subarray(body, body + size)))
  }
  return files
}

// A packaged chart: one top-level directory named like the chart. Returns its files relative to that directory.
export function chartFromArchive(archive, expectedName, bounds) {
  const files = readTarGz(archive, bounds)
  const tops = new Set([...files.keys()].map(path => path.split('/')[0]))
  if (tops.size !== 1 || (expectedName && !tops.has(expectedName))) {
    throw new InputError('ARCHIVE_INVALID', `The chart archive must contain exactly one directory${expectedName ? ` named ${expectedName}` : ''}.`)
  }
  const [top] = tops
  return Object.fromEntries([...files].map(([path, data]) => [path.slice(top.length + 1), data]).filter(([path]) => path))
}

// Packaged subcharts (charts/*.tgz) are expanded into directories, recursively, within the same bounds.
export function expandSubcharts(files, budget = { entries: MAX_ARCHIVE_ENTRIES, bytes: MAX_EXPANDED_BYTES }) {
  const out = {}
  for (const [path, data] of Object.entries(files)) {
    const match = /^((?:.*\/)?charts)\/([^/]+)\.tgz$/.exec(path)
    if (!match) { out[path] = data; continue }
    const inner = readTarGz(data, { maxEntries: budget.entries, maxBytes: budget.bytes })
    const tops = new Set([...inner.keys()].map(item => item.split('/')[0]))
    if (tops.size !== 1) throw new InputError('ARCHIVE_INVALID', `The packaged subchart ${path} must contain exactly one directory.`)
    const [top] = tops
    const nested = expandSubcharts(Object.fromEntries([...inner].map(([item, value]) => [item.slice(top.length + 1), value]).filter(([item]) => item)), budget)
    for (const [item, value] of Object.entries(nested)) out[`${match[1]}/${top}/${item}`] = value
  }
  const entries = Object.keys(out).length
  const bytes = Object.values(out).reduce((sum, data) => sum + data.length, 0)
  if (entries > MAX_ARCHIVE_ENTRIES || bytes > MAX_EXPANDED_BYTES) throw new InputError('ARCHIVE_TOO_LARGE', 'The chart is larger than 1,000 files or 20 MiB.')
  return out
}

// ---- Git inputs -----------------------------------------------------------------------------------------------------
// The app's canonical inputs at one commit. `app` is the validated contract app (paths already prefixed with `dir`).
export function gitInputs(snapshot, app, dir, environment) {
  const tree = snapshot.tree(dir)
  if (!tree) throw new InputError('TREE_MISSING', `The app directory ${dir} does not exist at this commit.`)
  const skipped = snapshot.skipped.filter(path => path === dir || path.startsWith(`${dir}/`))
  if (skipped.length) throw new InputError('TREE_INCOMPLETE', `The app directory contains links or submodules (${skipped.slice(0, 3).join(', ')}).`)
  const environments = app.spec.environments
  if (environment !== undefined && !Object.hasOwn(environments, environment)) throw new InputError('ENVIRONMENT_UNKNOWN', `The app has no environment ${environment}.`)
  if (environment === undefined && Object.keys(environments).length) throw new InputError('ENVIRONMENT_REQUIRED', 'Choose one of the app\'s environments.')
  const valuePaths = [...app.spec.values, ...(environment === undefined ? [] : environments[environment])]
  const values = valuePaths.map(path => {
    if (!path.startsWith(`${dir}/`)) throw new InputError('TREE_ESCAPE', `${path} is outside the app directory.`)
    const data = snapshot.read(path, MAX_VALUES_BYTES)
    if (data === null) throw new InputError('VALUES_MISSING', `${path} does not exist at this commit.`)
    return { path, data, digest: sha256Of(data) }
  })
  let chartFiles = null
  if (app.spec.chart.kind === 'local') {
    const root = app.spec.chart.path
    if (root !== dir && !root.startsWith(`${dir}/`)) throw new InputError('TREE_ESCAPE', 'The chart is outside the app directory.')
    const paths = snapshot.paths().filter(path => path.startsWith(`${root}/`))
    if (paths.length > MAX_ARCHIVE_ENTRIES) throw new InputError('ARCHIVE_TOO_LARGE', 'The chart has more than 1,000 files.')
    let bytes = 0
    chartFiles = {}
    for (const path of paths) {
      const data = snapshot.read(path, MAX_EXPANDED_BYTES)
      bytes += data.length
      if (bytes > MAX_EXPANDED_BYTES) throw new InputError('ARCHIVE_TOO_LARGE', 'The chart is larger than 20 MiB.')
      chartFiles[path.slice(root.length + 1)] = data
    }
    chartFiles = expandSubcharts(chartFiles)
  }
  return { commit: snapshot.commit, tree, values, chartFiles }
}

// ---- bounded HTTPS --------------------------------------------------------------------------------------------------
// One GET without automatic redirects; the body is capped. Returns { status, headers, body }.
export function boundedGet(url, { headers = {}, maxBytes = MAX_DOWNLOAD_BYTES, timeoutMs = 30_000, ca } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    if (target.protocol !== 'https:') { reject(new InputError('FETCH_REFUSED', 'Only HTTPS is allowed.')); return }
    const req = httpsRequest(target, { method: 'GET', headers: { 'User-Agent': 'openkubes-console', ...headers }, agent: false,
      minVersion: 'TLSv1.2', signal: AbortSignal.timeout(timeoutMs), ...(ca ? { ca } : {}) }, response => {
      const chunks = []
      let length = 0
      response.on('data', chunk => {
        length += chunk.length
        if (length > maxBytes) { response.destroy(); reject(new InputError('FETCH_TOO_LARGE', 'The download is larger than 10 MiB.')) } else chunks.push(chunk)
      })
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
      response.on('error', () => reject(new InputError('FETCH_FAILED', 'The download failed.')))
    })
    req.on('error', (error) => reject(error instanceof InputError ? error : new InputError('FETCH_FAILED', 'The chart host could not be reached.')))
    req.end()
  })
}

// Follows at most three redirects, and only on the same host (scheme and port included).
async function fetchSameHost(url, get, options = {}) {
  let current = new URL(url)
  const origin = current.origin
  for (let hop = 0; hop < 4; hop++) {
    const response = await get(current.href, options)
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      const next = new URL(response.headers.location, current)
      if (next.origin !== origin) throw new InputError('FETCH_REDIRECT', `The chart host redirected to another host (${next.host}).`)
      current = next
      continue
    }
    return { ...response, url: current.href }
  }
  throw new InputError('FETCH_REDIRECT', 'The chart host redirected too often.')
}

async function okBody(url, get, options) {
  const response = await fetchSameHost(url, get, options)
  if (response.status !== 200) throw new InputError('FETCH_STATUS', `The chart host answered ${response.status}.`)
  return response
}

// HTTPS chart repository: index.yaml, then the archive of the exact version, verified by its digest.
async function fetchHttpsChart(chart, get) {
  const base = chart.repository.replace(/\/+$/, '')
  const index = await okBody(`${base}/index.yaml`, get)
  let document
  try { document = yaml.load(index.body.toString('utf8'), { schema: yaml.CORE_SCHEMA }) } catch { document = null }
  const versions = document?.entries?.[chart.name]
  const entry = Array.isArray(versions) ? versions.find(item => String(item?.version) === chart.version) : undefined
  const url = Array.isArray(entry?.urls) && typeof entry.urls[0] === 'string' ? new URL(entry.urls[0], `${base}/`) : null
  if (!url) throw new InputError('CHART_NOT_FOUND', `Version ${chart.version} of ${chart.name} is not in the repository index.`)
  if (url.origin !== new URL(base).origin) throw new InputError('FETCH_REDIRECT', `The repository index points to another host (${url.host}).`)
  const archive = await okBody(url.href, get)
  if (sha256Of(archive.body) !== chart.digest) throw new InputError('DIGEST_MISMATCH', 'The chart archive does not match its pinned digest.')
  return archive.body
}

// OCI: the manifest by digest (bytes verified), then the Helm chart layer by its digest (bytes verified). Anonymous
// bearer tokens are requested only from the registry's own host.
async function fetchOciChart(chart, get) {
  const reference = chart.repository.replace(/^oci:\/\//, '').replace(/\/+$/, '')
  const [host, ...path] = reference.split('/')
  const name = [...path, chart.name].join('/')
  const origin = `https://${host}`
  let authorization
  const registryGet = async (url, accept) => {
    const headers = { Accept: accept, ...(authorization ? { Authorization: authorization } : {}) }
    let response = await fetchSameHost(url, get, { headers })
    if (response.status === 401 && !authorization) {
      const challenge = /^Bearer\s+(.*)$/i.exec(String(response.headers['www-authenticate'] ?? ''))?.[1] ?? ''
      const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1], match[2]]))
      if (!params.realm || new URL(params.realm).origin !== origin) throw new InputError('FETCH_AUTH', 'The registry requires credentials; only anonymous pulls are supported.')
      const tokenUrl = new URL(params.realm)
      if (params.service) tokenUrl.searchParams.set('service', params.service)
      tokenUrl.searchParams.set('scope', params.scope ?? `repository:${name}:pull`)
      const token = await okBody(tokenUrl.href, get, { maxBytes: 64 * 1024 })
      let parsed
      try { parsed = JSON.parse(token.body.toString('utf8')) } catch { parsed = null }
      const value = parsed?.token ?? parsed?.access_token
      if (typeof value !== 'string') throw new InputError('FETCH_AUTH', 'The registry refused an anonymous pull.')
      authorization = `Bearer ${value}`
      response = await fetchSameHost(url, get, { headers: { ...headers, Authorization: authorization } })
    }
    if (response.status !== 200) throw new InputError('FETCH_STATUS', `The registry answered ${response.status}.`)
    return response
  }
  const manifest = await registryGet(`${origin}/v2/${name}/manifests/${chart.digest}`, 'application/vnd.oci.image.manifest.v1+json')
  if (sha256Of(manifest.body) !== chart.digest) throw new InputError('DIGEST_MISMATCH', 'The OCI manifest does not match its pinned digest.')
  let document
  try { document = JSON.parse(manifest.body.toString('utf8')) } catch { document = null }
  const layers = Array.isArray(document?.layers) ? document.layers.filter(layer => layer?.mediaType === HELM_LAYER) : []
  if (layers.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(layers[0].digest ?? '')) throw new InputError('CHART_NOT_FOUND', 'The OCI artifact has no single Helm chart layer.')
  const layer = await registryGet(`${origin}/v2/${name}/blobs/${layers[0].digest}`, HELM_LAYER)
  if (sha256Of(layer.body) !== layers[0].digest) throw new InputError('DIGEST_MISMATCH', 'The OCI chart layer does not match its digest.')
  return layer.body
}

// Fetches an external chart and returns its files (relative to the chart root, packaged subcharts expanded).
export async function fetchExternalChart(chart, { get = boundedGet } = {}) {
  const archive = chart.repository.startsWith('oci://') ? await fetchOciChart(chart, get) : await fetchHttpsChart(chart, get)
  return { archiveDigest: sha256Of(archive), files: expandSubcharts(chartFromArchive(archive, chart.name)) }
}
