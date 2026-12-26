// The read-only App Catalog over the Git Connector: each source's default ref is resolved to a commit (at most once a
// minute per source, or on a Super Admin refresh) and its apps are discovered at exactly that commit. One failing
// source never hides the others.
import { GitError } from '../gitConnector/connector.mjs'
import { appDetail, discoverApps } from './discovery.mjs'

const REFRESH_MS = 60_000
const problemOf = (error) => error instanceof GitError ? { code: error.code, message: error.message }
  : { code: 'UNAVAILABLE', message: 'The source could not be read.' }

// "Open in Git" links for well-known hosts; other hosts get none rather than a guessed URL.
export function webFileUrl(url, commit, path) {
  const base = url.replace(/\.git$/, '')
  const host = new URL(url).hostname
  if (host === 'github.com') return `${base}/blob/${commit}/${path}`
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return `${base}/-/blob/${commit}/${path}`
  return null
}

export function createCatalogService({ store, connector, now = () => Date.now(), refreshMs = REFRESH_MS }) {
  const states = new Map()
  const inflight = new Map()

  async function refresh(source, { force = false, signal } = {}) {
    const state = states.get(source.id)
    if (!force && state && state.revision === source.revision && now() - state.checkedAt < refreshMs) return state
    if (inflight.has(source.id)) return inflight.get(source.id)
    const work = (async () => {
      try {
        const resolved = await connector.resolve(source, source.defaultRef, { signal })
        const snapshot = await connector.snapshot(source, resolved.commit, { signal })
        const { apps, truncated } = discoverApps(snapshot)
        const next = { revision: source.revision, checkedAt: now(), resolved, apps, truncated, problem: null }
        states.set(source.id, next)
        return next
      } catch (error) {
        // Keep the last good discovery visible, marked with the current problem.
        const next = { ...(state?.revision === source.revision ? state : { apps: [], resolved: null, truncated: false }),
          revision: source.revision, checkedAt: now(), problem: problemOf(error) }
        states.set(source.id, next)
        return next
      } finally { inflight.delete(source.id) }
    })()
    inflight.set(source.id, work)
    return work
  }

  async function catalog({ signal } = {}) {
    const sources = await store.all()
    for (const id of states.keys()) if (!sources.some(source => source.id === id)) states.delete(id)
    const results = await Promise.all(sources.map(async source => ({ source, state: await refresh(source, { signal }) })))
    return {
      sources: results.map(({ source, state }) => ({ id: source.id, name: source.name, url: source.url, defaultRef: source.defaultRef,
        commit: state.resolved?.commit ?? null, resolvedAt: state.resolved?.resolvedAt ?? null, refKind: state.resolved?.kind ?? null,
        appCount: state.apps.length, invalidCount: state.apps.filter(app => !app.valid).length, truncated: state.truncated,
        problem: state.problem })),
      apps: results.flatMap(({ source, state }) => state.apps.map(app => ({ ...app, sourceId: source.id, sourceName: source.name,
        commit: state.resolved?.commit ?? null }))),
    }
  }

  // One app at a ref the reader chose (default: the source's default ref), resolved to a commit once. Readers choose
  // among the source's listed tags and branches (or a commit at one of their tips); only the Super Admin's default ref
  // may name any commit. Arbitrary commits would let any reader make the Console fetch unbounded history.
  async function detail(sourceId, name, ref, { signal } = {}) {
    const source = await store.get(sourceId)
    if (!source) return null
    const refs = await connector.refs(source, { signal })
    const resolved = await connector.resolve(source, ref ?? source.defaultRef, { signal, listed: refs })
    if (ref !== undefined && ref !== source.defaultRef && resolved.kind === 'commit'
      && ![refs.head, ...refs.tags.map(item => item.commit), ...refs.branches.map(item => item.commit)].includes(resolved.commit)) {
      throw new GitError('REF_NOT_LISTED', 'Choose a listed tag or branch of this source.')
    }
    const snapshot = await connector.snapshot(source, resolved.commit, { signal })
    const app = appDetail(snapshot, name)
    if (!app) return null
    return {
      source: { id: source.id, name: source.name, url: source.url, defaultRef: source.defaultRef },
      resolved,
      refs: { tags: refs.tags.slice(0, 100), branches: refs.branches.slice(0, 100) },
      app: { ...app, files: app.files.map(file => ({ ...file, webUrl: webFileUrl(source.url, resolved.commit, file.path) })),
        readmeUrl: app.readme === null ? null : webFileUrl(source.url, resolved.commit, `apps/${name}/README.md`) },
    }
  }

  // Checks that a source configuration can be read: resolves its default ref and discovers its apps.
  async function test(source, { signal } = {}) {
    const resolved = await connector.resolve(source, source.defaultRef, { signal })
    const { apps } = discoverApps(await connector.snapshot(source, resolved.commit, { signal }))
    return { commit: resolved.commit, refKind: resolved.kind, appCount: apps.length, invalidCount: apps.filter(app => !app.valid).length }
  }

  const forget = (sourceId) => { states.delete(sourceId); connector.forget(sourceId) }
  return { catalog, detail, test, refresh, forget }
}
