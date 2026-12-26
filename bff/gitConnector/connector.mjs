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

export function createGitConnector({ transport = createSmartHttpTransport(), cacheBytes = 96 * 1024 * 1024, maxFiles = 20000 } = {}) {
  // Content-addressed by source and commit: a commit never changes, so a cached snapshot is always correct for it.
  const cache = new Map()
  let cachedBytes = 0
  const remember = (key, snapshot) => {
    if (snapshot.bytes > cacheBytes) return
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
  async function resolve(source, ref, { signal } = {}) {
    if (typeof ref !== 'string' || !REF.test(ref)) throw new GitError('REF_INVALID', 'Enter a tag, branch or commit.')
    const resolvedAt = new Date().toISOString()
    if (COMMIT.test(ref)) return { ref, commit: ref, kind: 'commit', resolvedAt }
    const all = await refs(source, { signal })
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
    const pack = await transport.fetchCommit({ ...connection(source), signal }, commit)
    const objects = readPack(pack)
    const root = objects.get(commit)
    if (!root || root.type !== 'commit' || objectId('commit', root.data) !== commit) {
      throw new GitError('NOT_FOUND', 'The Git server did not send the requested commit.')
    }
    const files = new Map()
    const skipped = []
    const walk = (treeId, prefix, depth) => {
      const tree = objects.get(treeId)
      if (!tree || tree.type !== 'tree') throw new GitError('PACK_INVALID', 'A tree is missing from the pack.')
      if (depth > 32) throw new GitError('TOO_LARGE', 'The repository is nested too deeply.')
      for (const entry of treeEntries(tree.data)) {
        const path = prefix + entry.name
        if (entry.mode === '40000') walk(entry.id, `${path}/`, depth + 1)
        else if (entry.mode === '100644' || entry.mode === '100755') files.set(path, entry.id)
        else skipped.push(path)
        if (files.size > maxFiles) throw new GitError('TOO_LARGE', 'The repository has too many files for the catalog.')
      }
    }
    walk(commitTree(root.data), '', 0)
    const read = (path, maxBytes = 256 * 1024) => {
      const id = files.get(path)
      if (!id) return null
      const blob = objects.get(id)
      if (!blob || blob.type !== 'blob') throw new GitError('PACK_INVALID', 'A file is missing from the pack.')
      if (blob.data.length > maxBytes) throw new GitError('TOO_LARGE', `${path} is larger than ${Math.round(maxBytes / 1024)} KiB.`)
      return blob.data
    }
    const result = Object.freeze({ commit, paths: () => [...files.keys()], has: path => files.has(path), skipped, read,
      digest: path => files.get(path) ?? null, bytes: pack.length })
    remember(key, result)
    return result
  }

  // Forget cached content of one source, for example after it was removed or its credential changed.
  const forget = (sourceId) => {
    for (const [key, value] of cache) if (key.startsWith(`${sourceId}\n`)) { cache.delete(key); cachedBytes -= value.bytes }
  }

  return { refs, resolve, snapshot, forget }
}
