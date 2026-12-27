// catalog.openkubes.io/v0alpha1 App: the metadata contract of one catalog application (apps/<name>/openkubes-app.yaml).
// Documented in contracts/catalog/v0alpha1/README.md. Strict: unknown keys are errors, so typos never pass silently.
// Values come only from files in Git; an external chart must be pinned by version and digest.
export const APP_API_VERSION = 'catalog.openkubes.io/v0alpha1'
export const APP_FILE = 'openkubes-app.yaml'

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const SHORT_NAME = /^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$/
const CHART_NAME = /^[a-z0-9]([-a-z0-9_.]{0,61}[a-z0-9])?$/
const VERSION = /^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/
const DIGEST = /^sha256:[a-f0-9]{64}$/
const RELATIVE_PATH = /^(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/

export class AppContractError extends Error {
  constructor(problems) {
    super(problems.join('; '))
    this.name = 'AppContractError'
    this.problems = problems
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// Validates a parsed document in directory `dir` (e.g. "apps/argo-cd"); `exists(path)` tells whether a file exists at
// the same commit. Returns the normalized app or throws AppContractError with every problem found.
export function validateApp(document, { dir, exists }) {
  const problems = []
  const problem = (message) => { problems.push(message) }
  const keys = (value, where, allowed) => {
    if (!isObject(value)) { problem(`${where} must be a mapping`); return false }
    for (const key of Object.keys(value)) if (!allowed.includes(key)) problem(`${where}.${key} is not part of the contract`)
    return true
  }
  const text = (value, where, max, required = false) => {
    if (value === undefined || value === null) { if (required) problem(`${where} is required`); return undefined }
    if (typeof value !== 'string' || !value.trim() || value.length > max) { problem(`${where} must be text of at most ${max} characters`); return undefined }
    return value.trim()
  }
  const file = (value, where, kind = 'file') => {
    if (typeof value !== 'string' || !RELATIVE_PATH.test(value)) { problem(`${where} must be a relative path inside the app directory`); return undefined }
    const path = `${dir}/${value.replace(/\/+$/, '')}`
    if (kind === 'file' && !exists(path)) problem(`${where}: ${value} does not exist at this commit`)
    if (kind === 'chart' && !exists(`${path}/Chart.yaml`)) problem(`${where}: ${value}/Chart.yaml does not exist at this commit`)
    return path
  }
  const files = (value, where) => {
    if (!Array.isArray(value) || value.length > 10) { problem(`${where} must be a list of at most 10 files`); return [] }
    return value.map((item, index) => file(item, `${where}[${index}]`)).filter(Boolean)
  }

  const name = dir.split('/').pop()
  if (!keys(document, 'document', ['apiVersion', 'kind', 'metadata', 'spec'])) throw new AppContractError(problems)
  if (document.apiVersion !== APP_API_VERSION) problem(`apiVersion must be ${APP_API_VERSION}`)
  if (document.kind !== 'App') problem('kind must be App')

  const metadata = {}
  if (keys(document.metadata, 'metadata', ['name', 'title', 'description', 'categories', 'icon'])) {
    const m = document.metadata
    if (m.name !== name) problem(`metadata.name must equal the directory name "${name}"`)
    if (!DNS_LABEL.test(name)) problem('the app directory name must be a DNS label (lowercase letters, digits and "-")')
    metadata.name = name
    metadata.title = text(m.title, 'metadata.title', 80) ?? name
    metadata.description = text(m.description, 'metadata.description', 300) ?? ''
    if (m.categories !== undefined) {
      if (!Array.isArray(m.categories) || m.categories.length > 8 || m.categories.some(c => typeof c !== 'string' || !SHORT_NAME.test(c))) {
        problem('metadata.categories must be a list of at most 8 short lowercase names')
      } else metadata.categories = [...new Set(m.categories)]
    }
    metadata.categories ??= []
    if (m.icon !== undefined) file(m.icon, 'metadata.icon')
  }

  const spec = {}
  if (keys(document.spec, 'spec', ['chart', 'values', 'environments', 'install', 'requires'])) {
    const s = document.spec
    if (keys(s.chart, 'spec.chart', ['external', 'local'])) {
      const choices = ['external', 'local'].filter(key => s.chart[key] !== undefined)
      if (choices.length !== 1) problem('spec.chart must have exactly one of external or local')
      else if (choices[0] === 'external' && keys(s.chart.external, 'spec.chart.external', ['repository', 'name', 'version', 'digest'])) {
        const e = s.chart.external
        const repository = text(e.repository, 'spec.chart.external.repository', 300, true)
        if (repository && !/^(https|oci):\/\/[^\s/]+(\/\S*)?$/.test(repository)) problem('spec.chart.external.repository must start with https:// or oci://')
        if (typeof e.name !== 'string' || !CHART_NAME.test(e.name)) problem('spec.chart.external.name must be a chart name')
        if (typeof e.version !== 'string' || !VERSION.test(e.version)) problem('spec.chart.external.version must be an exact version')
        if (e.digest === undefined) problem('spec.chart.external.digest is required: external charts must be pinned by digest')
        else if (typeof e.digest !== 'string' || !DIGEST.test(e.digest)) problem('spec.chart.external.digest must be sha256:<64 lowercase hex>')
        spec.chart = { kind: 'external', repository, name: e.name, version: e.version, digest: e.digest }
      } else if (choices[0] === 'local' && keys(s.chart.local, 'spec.chart.local', ['path'])) {
        spec.chart = { kind: 'local', path: file(s.chart.local.path, 'spec.chart.local.path', 'chart') }
      }
    }
    spec.values = s.values === undefined ? [] : files(s.values, 'spec.values')
    spec.environments = {}
    if (s.environments !== undefined && keys(s.environments, 'spec.environments', Object.keys(s.environments ?? {}))) {
      const names = Object.keys(s.environments)
      if (names.length > 10) problem('spec.environments may define at most 10 environments')
      for (const environment of names) {
        if (!SHORT_NAME.test(environment)) problem(`spec.environments.${environment}: names are short lowercase names`)
        else spec.environments[environment] = files(s.environments[environment], `spec.environments.${environment}`)
      }
    }
    if (keys(s.install, 'spec.install', ['releaseName', 'namespace', 'scope'])) {
      const i = s.install
      if (typeof i.releaseName !== 'string' || !DNS_LABEL.test(i.releaseName) || i.releaseName.length > 53) problem('spec.install.releaseName must be a DNS label of at most 53 characters')
      if (!['Namespaced', 'Cluster'].includes(i.scope)) problem('spec.install.scope must be Namespaced or Cluster')
      if (typeof i.namespace !== 'string' || !(DNS_LABEL.test(i.namespace) || i.namespace === 'selectable')) problem('spec.install.namespace must be a namespace name or "selectable"')
      else if (i.scope === 'Cluster' && i.namespace === 'selectable') problem('spec.install.namespace must be fixed for Cluster scope apps')
      spec.install = { releaseName: i.releaseName, namespace: i.namespace, scope: i.scope }
    }
    if (s.requires !== undefined && keys(s.requires, 'spec.requires', ['kubernetes'])) {
      spec.requires = { kubernetes: text(s.requires.kubernetes, 'spec.requires.kubernetes', 40) ?? null }
    }
    spec.requires ??= { kubernetes: null }
  }
  if (problems.length) throw new AppContractError(problems)
  return { metadata, spec }
}
