// The reusable read-only Git Connector (docs/architecture/app-catalog-git-connector.md §1). Consumers (App Catalog
// today, GitOps and Skills later) pass a source and get refs, an exact commit and files at that commit. The connector
// knows nothing about catalog metadata. It never writes to a repository.
//
// A source: { id, url, username, credential, ca } — credential and ca may be null. The credential is used only for
// the HTTP Authorization header and is never logged or returned.
import { GitError, commitTree, objectId, readPack, treeEntries } from './pack.mjs'
import { createSmartHttpTransport } from './smartHttp.mjs'

export { GitError } from './pack.mjs'

const COMMIT = /^[0-9a-f]{40}$/
// A ref as a user writes it: a tag, a branch, a full ref name or a commit id. No "..", no leading or trailing "/".
export const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/

const connection = (source) => ({
  url: source.url,
  ca: source.ca || undefined,
  auth: source.credential ? { username: source.username || 'git', credential: source.credential } : undefined,
})

// Fetching and unpacking a commit is the expensive step (network, inflate, SHA-1 on the event loop). Any reader can ask
// for a listed revision, so fetches run one at a time process-wide (maxFetches), the same commit is fetched once however
// many requests wait for it, and at most maxWaiting further fetches may queue; beyond that the connector answers BUSY.
export function createGitConnector({ transport = createSmartHttpTransport(), cacheBytes = 96 * 1024 * 1024, maxFiles = 20000,
  maxFetches = 1, maxWaiting = 8 } = {}) {
  // Content-addressed by source and commit: a commit never changes, so a cached snapshot is always correct for it.
  const cache = new Map()
  const inflight = new Map()
  let cachedBytes = 0
  let running = 0
  const queue = []
  const slot = () => {
    if (running < maxFetches) { running++; return Promise.resolve() }
    if (queue.length >= maxWaiting) return Promise.reject(new GitError('BUSY', 'The catalog is busy reading other revisions. Try again shortly.'))
    return new Promise(resolve => queue.push(resolve))
  }
  const release = () => {
    const next = queue.shift()
    if (next) next()
    else running--
  }
  const remember = (key, snapshot) => {
    if (snapshot.bytes > cacheBytes || cache.has(key)) return
    cache.set(key, snapshot)
    cachedBytes += snapshot.bytes
    for (const [oldest, value] of cache) {
      if (cachedBytes <= cacheBytes) break
      cache.delete(oldest)
      cachedBytes -= value.bytes
    }
  }

  async function refs(source, { signal } = {}) {
    const all = await transport.listRefs({ ...connection(source), signal })
    const head = all.find(ref => ref.name === 'HEAD')
    return {
      head: head?.id ?? null,
      branches: all.filter(ref => ref.name.startsWith('refs/heads/')).map(ref => ({ name: ref.name.slice(11), commit: ref.id })),
      tags: all.filter(ref => ref.name.startsWith('refs/tags/')).map(ref => ({ name: ref.name.slice(10), commit: ref.id })),
    }
  }

  // Resolves a tag, branch, full ref name or commit id to a commit id, once. Tags win over branches of the same name.
  // `listed` (the result of refs()) avoids a second ls-refs when the caller already listed them.
  async function resolve(source, ref, { signal, listed } = {}) {
    if (typeof ref !== 'string' || !REF.test(ref)) throw new GitError('REF_INVALID', 'Enter a tag, branch or commit.')
    const resolvedAt = new Date().toISOString()
    if (COMMIT.test(ref)) return { ref, commit: ref, kind: 'commit', resolvedAt }
    const all = listed ?? await refs(source, { signal })
    if (ref === 'HEAD' && all.head) return { ref, commit: all.head, kind: 'head', resolvedAt }
    const short = ref.replace(/^refs\/(tags|heads)\//, '')
    const tag = (!ref.startsWith('refs/heads/')) && all.tags.find(item => item.name === short)
    if (tag) return { ref: short, commit: tag.commit, kind: 'tag', resolvedAt }
    const branch = (!ref.startsWith('refs/tags/')) && all.branches.find(item => item.name === short)
    if (branch) return { ref: short, commit: branch.commit, kind: 'branch', resolvedAt }
    throw new GitError('REF_NOT_FOUND', `No tag or branch named "${ref}".`)
  }

  // The files of one commit: Map<path, blob id>. Symbolic links and submodules are listed as skipped, never followed.
  async function snapshot(source, commit, { signal } = {}) {
    if (!COMMIT.test(commit)) throw new GitError('REF_INVALID', 'Not a commit id.')
    const key = `${source.id}\n${commit}`
    const cached = cache.get(key)
    if (cached) {
      cache.delete(key)
      cache.set(key, cached)
      return cached
    }
    // One fetch per (source, commit): later requests share it. It runs without any one request's signal, so a client
    // that goes away does not fail the others; the transport's own timeout still bounds it.
    if (!inflight.has(key)) {
      const work = (async () => {
        await slot()
        try { return await build(source, commit) } finally { release() }
      })()
      inflight.set(key, work)
      work.then(() => inflight.delete(key), () => inflight.delete(key))
    }
    const shared = inflight.get(key)
    if (!signal) return shared
    signal.throwIfAborted()
    return Promise.race([shared, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new GitError('TIMEOUT', 'The request was cancelled.')), { once: true }))])
  }

  async function build(source, commit) {
    const pack = await transport.fetchCommit(connection(source), commit)
    const objects = readPack(pack)
    const root = objects.get(commit)
    if (!root || root.type !== 'commit' || objectId('commit', root.data) !== commit) {
      throw new GitError('NOT_FOUND', 'The Git server did not send the requested commit.')
    }
    const files = new Map()
    const skipped = []
    // Tree ids by directory path ('' for the root, 'apps/x' for a directory): App Catalog M2 binds an app's canonical tree.
    const trees = new Map()
    const walk = (treeId, prefix, depth) => {
      const tree = objects.get(treeId)
      if (!tree || tree.type !== 'tree') throw new GitError('PACK_INVALID', 'A tree is missing from the pack.')
      if (depth > 32) throw new GitError('TOO_LARGE', 'The repository is nested too deeply.')
      trees.set(prefix.replace(/\/$/, ''), treeId)
      for (const entry of treeEntries(tree.data)) {
        const path = prefix + entry.name
        if (entry.mode === '40000') walk(entry.id, `${path}/`, depth + 1)
        else if (entry.mode === '100644' || entry.mode === '100755') files.set(path, entry.id)
        else skipped.push(path)
        if (files.size > maxFiles) throw new GitError('TOO_LARGE', 'The repository has too many files for the catalog.')
      }
    }
    walk(commitTree(root.data), '', 0)
    // Keep only the files of this commit (not the pack or its trees) and account for what stays in memory.
    const blobs = new Map()
    let bytes = 0
    for (const id of new Set(files.values())) {
      const blob = objects.get(id)
      if (!blob || blob.type !== 'blob') throw new GitError('PACK_INVALID', 'A file is missing from the pack.')
      blobs.set(id, blob.data)
      bytes += blob.data.length
    }
    const read = (path, maxBytes = 256 * 1024) => {
      const id = files.get(path)
      if (!id) return null
      const data = blobs.get(id)
      if (data.length > maxBytes) throw new GitError('TOO_LARGE', `${path} is larger than ${Math.round(maxBytes / 1024)} KiB.`)
      return data
    }
    const result = Object.freeze({ commit, paths: () => [...files.keys()], has: path => files.has(path), skipped, read,
      digest: path => files.get(path) ?? null, tree: path => trees.get(path) ?? null, bytes })
    remember(`${source.id}\n${commit}`, result)
    return result
  }

  // Forget cached content of one source, for example after it was removed or its credential changed.
  const forget = (sourceId) => {
    for (const [key, value] of cache) if (key.startsWith(`${sourceId}\n`)) { cache.delete(key); cachedBytes -= value.bytes }
  }

  return { refs, resolve, snapshot, forget }
}
