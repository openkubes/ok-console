// App discovery at one exact commit: apps/*/openkubes-app.yaml. Invalid metadata is reported per app and never hides
// the other apps. Files are shown read-only; configuration changes belong in Git.
import { createHash } from 'node:crypto'
import { APP_FILE, AppContractError, validateApp } from './contract.mjs'
import { YamlSubsetError, parseYamlSubset } from './yamlSubset.mjs'
import { GitError } from '../gitConnector/connector.mjs'

const APP_PATH = new RegExp(`^apps/([^/]+)/${APP_FILE.replace('.', '\\.')}$`)
const MAX_APPS = 200
const sha256 = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`

function readText(snapshot, path, maxBytes) {
  const data = snapshot.read(path, maxBytes)
  if (data === null) return null
  if (data.includes(0)) throw new GitError('BINARY', `${path} is not a text file.`)
  return data.toString('utf8')
}

// Also used by App Catalog M2 (lifecycle/service.mjs) to load the validated contract of one app at a pinned commit.
export function loadApp(snapshot, name) {
  const dir = `apps/${name}`
  const path = `${dir}/${APP_FILE}`
  try {
    const document = parseYamlSubset(readText(snapshot, path, 64 * 1024))
    return { name, dir, path, app: validateApp(document, { dir, exists: (file) => snapshot.has(file) }) }
  } catch (error) {
    const problems = error instanceof AppContractError ? error.problems
      : error instanceof YamlSubsetError || error instanceof GitError ? [`${APP_FILE}: ${error.message}`]
        : [`${APP_FILE} could not be read`]
    return { name, dir, path, problems }
  }
}

const summary = ({ name, path, app, problems }) => problems
  ? { name, title: name, description: '', categories: [], valid: false, problems, path, chart: null, scope: null, namespace: null, environments: [] }
  : { name, title: app.metadata.title, description: app.metadata.description, categories: app.metadata.categories,
    valid: true, problems: [], path, chart: app.spec.chart, scope: app.spec.install.scope, namespace: app.spec.install.namespace,
    environments: Object.keys(app.spec.environments) }

// All apps of a snapshot, valid or not, sorted by name.
export function discoverApps(snapshot) {
  const names = snapshot.paths().map(path => APP_PATH.exec(path)?.[1]).filter(Boolean).sort()
  const truncated = names.length > MAX_APPS
  return { apps: names.slice(0, MAX_APPS).map(name => summary(loadApp(snapshot, name))), truncated }
}

// One app with its README, values files and environment overlays as read-only text, each with its sha256.
export function appDetail(snapshot, name) {
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(name) || !snapshot.has(`apps/${name}/${APP_FILE}`)) return null
  const loaded = loadApp(snapshot, name)
  const base = summary(loaded)
  if (!loaded.app) return { ...base, readme: null, files: [] }
  const shown = new Map()
  const show = (path, role) => {
    const entry = shown.get(path) ?? { path, roles: [] }
    if (!entry.roles.includes(role)) entry.roles.push(role)
    shown.set(path, entry)
  }
  loaded.app.spec.values.forEach(path => show(path, 'values'))
  for (const [environment, paths] of Object.entries(loaded.app.spec.environments)) paths.forEach(path => show(path, `environment:${environment}`))
  if (loaded.app.spec.chart.kind === 'local') show(`${loaded.app.spec.chart.path}/Chart.yaml`, 'chart')
  show(loaded.path, 'metadata')
  const files = [...shown.values()].map(entry => {
    try {
      const content = readText(snapshot, entry.path, 256 * 1024)
      return { ...entry, content, digest: sha256(content) }
    } catch (error) {
      return { ...entry, content: null, digest: null, problem: error instanceof GitError ? error.message : 'The file could not be read.' }
    }
  })
  let readme = null
  try { readme = readText(snapshot, `apps/${name}/README.md`, 256 * 1024) } catch { readme = null }
  return { ...base, values: loaded.app.spec.values, environmentFiles: loaded.app.spec.environments, install: loaded.app.spec.install,
    requires: loaded.app.spec.requires, readme, files }
}
