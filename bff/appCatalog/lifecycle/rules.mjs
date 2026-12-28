// App Catalog M2 §7: the scope check and the restricted chart contract (D8), applied before any write.
//
// Chart files (the original chart and every vendored subchart): no `crds/` directory, no `lookup` in templates, no
// undeclared dependency. Rendered objects: no Secret objects, no hooks except `test` (removed and never run), no
// `helm.sh/resource-policy`, API group and resource (resolved through discovery) writable by the Editor preset, only the
// target namespace, and no claim-generating Pod templates (StatefulSet volumeClaimTemplates, generic ephemeral volumes).
// The Editor rules themselves are unchanged (D5); this is an additional Console constraint.
import yaml from 'js-yaml'
import { EDITOR_RULES } from '../../accessAssignments/accessSetup.mjs'
import { isProtected } from '../../accessAssignments/protectedNamespaces.mjs'

// The API group/resource pairs the Editor preset may create, without subresources. Secrets are writable by Editor but
// excluded by the restricted contract.
export const EDITOR_WRITABLE = Object.freeze(new Set(EDITOR_RULES
  .filter(rule => rule.verbs.includes('create'))
  .flatMap(rule => rule.apiGroups.flatMap(group => rule.resources.filter(resource => !resource.includes('/')).map(resource => `${group}/${resource}`)))
  .filter(key => key !== '/secrets')))

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const HOOK = 'helm.sh/hook'
const TEST_HOOKS = new Set(['test', 'test-success'])
const LOOKUP = /\{\{[^}]*\blookup\b/

// Chart roots in a file map ({ 'Chart.yaml': …, 'charts/sub/Chart.yaml': … }): '' and every vendored subchart directory.
export function chartRoots(paths) {
  return [...new Set(paths.filter(path => path === 'Chart.yaml' || /(^|\/)charts\/[^/]+\/Chart\.yaml$/.test(path))
    .map(path => path.slice(0, -'Chart.yaml'.length)))].sort()
}

function parseChartYaml(text) {
  try {
    const document = yaml.load(text, { schema: yaml.CORE_SCHEMA })
    return isObject(document) ? document : null
  } catch { return null }
}

// Checks the chart files before rendering. `files` maps paths relative to the chart root to Buffers; packaged subcharts
// must already be expanded into directories. Returns refusal reasons (empty when the chart passes).
export function checkChartFiles(files) {
  const paths = Object.keys(files)
  const problems = []
  const roots = chartRoots(paths)
  if (!roots.includes('')) return ['The chart has no Chart.yaml.']
  for (const root of roots) {
    const label = root === '' ? 'The chart' : `Subchart ${root.slice(0, -1)}`
    if (paths.some(path => path.startsWith(`${root}crds/`))) problems.push(`${label} has a crds/ directory (CRDs are out of scope).`)
    const chart = parseChartYaml(files[`${root}Chart.yaml`].toString('utf8'))
    if (!chart) { problems.push(`${label}: Chart.yaml is not valid.`); continue }
    const requirements = files[`${root}requirements.yaml`] ? parseChartYaml(files[`${root}requirements.yaml`].toString('utf8')) : null
    const dependencies = [...(Array.isArray(chart.dependencies) ? chart.dependencies : []),
      ...(Array.isArray(requirements?.dependencies) ? requirements.dependencies : [])]
    for (const dependency of dependencies) {
      const name = isObject(dependency) && typeof dependency.name === 'string' ? dependency.name : null
      const vendored = name && paths.some(path => path === `${root}charts/${name}/Chart.yaml`)
      if (!vendored) problems.push(`${label} declares dependency ${name ?? '(unnamed)'} that is not vendored under charts/.`)
    }
    // Every vendored directory must be declared or be a plain subchart; a Chart.lock without vendored charts is refused above.
    for (const path of paths) {
      if (!path.startsWith(`${root}templates/`)) continue
      const inner = path.slice(root.length)
      // A path inside a nested subchart belongs to that subchart's root.
      if (roots.some(other => other !== root && other.startsWith(root) && path.startsWith(other))) continue
      if (LOOKUP.test(files[path].toString('utf8'))) problems.push(`${label}: ${inner} uses lookup (rendering must not read the cluster).`)
    }
  }
  return problems
}

// The Pod specs of a workload object (Pod and every workload template).
export function podSpecsOf(object) {
  const spec = object.spec
  if (!isObject(spec)) return []
  switch (`${object.apiVersion.includes('/') ? object.apiVersion.split('/')[0] : ''}/${object.kind}`) {
    case '/Pod': return [spec]
    case 'apps/Deployment': case 'apps/ReplicaSet': case 'apps/StatefulSet': case 'apps/DaemonSet': case 'batch/Job':
      return isObject(spec.template?.spec) ? [spec.template.spec] : []
    case 'batch/CronJob': return isObject(spec.jobTemplate?.spec?.template?.spec) ? [spec.jobTemplate.spec.template.spec] : []
    default: return []
  }
}

// Checks the parsed rendering (manifest.mjs objects). `resolve(identity, apiVersion)` returns { resource, namespaced }
// from discovery, or null for an unknown kind. Returns { objects, removed, problems }: test hooks are removed.
export function checkRendering(parsed, { targetNamespace, protectedNamespaces, resolve }) {
  const problems = []
  const objects = []
  const removed = []
  if (isProtected(targetNamespace, protectedNamespaces)) problems.push(`Namespace ${targetNamespace} is protected.`)
  for (const item of parsed) {
    const { object, identity } = item
    const label = `${object.kind}/${object.metadata.name}`
    const annotations = isObject(object.metadata.annotations) ? object.metadata.annotations : {}
    if (annotations[HOOK] !== undefined) {
      const kinds = String(annotations[HOOK]).split(',').map(value => value.trim()).filter(Boolean)
      if (kinds.length && kinds.every(kind => TEST_HOOKS.has(kind))) { removed.push(item); continue }
      problems.push(`${label} is a Helm hook (${annotations[HOOK]}); hooks are not supported.`)
      continue
    }
    if (identity.group === '' && object.kind === 'Secret') { problems.push(`${label}: Secret objects are not supported; reference existing Secrets by name.`); continue }
    if (annotations['helm.sh/resource-policy'] !== undefined) problems.push(`${label} carries helm.sh/resource-policy; retained objects are not supported.`)
    if (object.metadata.namespace !== undefined && object.metadata.namespace !== targetNamespace) {
      problems.push(`${label} targets namespace ${object.metadata.namespace}; only ${targetNamespace} is allowed.`)
    }
    const mapping = resolve(identity, object.apiVersion)
    if (!mapping) problems.push(`${label}: kind ${object.apiVersion}/${object.kind} is unknown to the cluster.`)
    else if (!mapping.namespaced) problems.push(`${label} is cluster-scoped; cluster-scoped objects are out of scope.`)
    else if (!EDITOR_WRITABLE.has(`${identity.group}/${mapping.resource}`)) {
      problems.push(`${label}: ${identity.group || 'core'}/${mapping.resource} is not writable for Editors.`)
    }
    if (identity.group === 'apps' && object.kind === 'StatefulSet' && Array.isArray(object.spec?.volumeClaimTemplates) && object.spec.volumeClaimTemplates.length) {
      problems.push(`${label} has volumeClaimTemplates; claims created by controllers are not supported.`)
    }
    for (const spec of podSpecsOf(object)) {
      if (Array.isArray(spec.volumes) && spec.volumes.some(volume => isObject(volume) && volume.ephemeral !== undefined)) {
        problems.push(`${label} uses a generic ephemeral volume; claims created by controllers are not supported.`)
      }
    }
    objects.push(item)
  }
  return { objects, removed, problems }
}
