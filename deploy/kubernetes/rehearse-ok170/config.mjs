import { readFileSync, statSync, existsSync } from 'node:fs'
import { resolve, dirname, isAbsolute } from 'node:path'
import { parse, isRecord } from '../recovery-image.mjs'

export function stop(scope, reason) { throw new Error(`STOP ${scope} ${reason}`) }
export const readJson = (path) => parse('json', readFileSync(path, 'utf8'), 'STOP config invalid JSON')
export function exact(value, required, optional = []) {
  if (!isRecord(value) || required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => ![...required, ...optional].includes(key))) stop('config', 'keys') // guard: config-keys
}
export function text(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) stop('config', 'string') // guard: config-string
}
export function kubeconfigPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes(':')) stop('target', 'absolute single kubeconfig path required') // guard: target-path
}
export function loadConfig(path) {
  const config = readJson(path)
  validateConfig(config)
  const base = dirname(resolve(path))
  for (const key of ['kubeconfig', 'referenceFieldsDir', 'releaseJson', 'identifiersJson', 'reviewedCheckout', 'ingressCaFile', 'pullSecretFile']) {
    if (config[key] !== undefined) config[key] = resolve(base, config[key])
  }
  for (const key of ['clientSecretFile', 'caFile', 'testIdentitiesFile', 'subjectMappingsFile']) config.oidc[key] = resolve(base, config.oidc[key])
  for (const file of suppliedFiles(config)) {
    if (!existsSync(file) || !statSync(file).isFile()) stop('config', 'supplied file') // guard: config-file
  }
  for (const key of ['referenceFieldsDir', 'reviewedCheckout']) {
    if (!existsSync(config[key]) || !statSync(config[key]).isDirectory()) stop('config', 'directory') // guard: config-directory
  }
  if (!existsSync(resolve(config.referenceFieldsDir, 'objects.json')) || !statSync(resolve(config.referenceFieldsDir, 'objects.json')).isFile()) stop('config', 'objects.json') // guard: config-objects
  readJson(resolve(config.referenceFieldsDir, 'objects.json'))
  return config
}
export function validateConfig(config) {
  exact(config, ['kubeconfig', 'expectedServer', 'expectedKubeSystemUid', 'nodePrefix', 'forbiddenServers', 'liveBaseline', 'referenceFieldsDir', 'releaseJson', 'identifiersJson', 'reviewedCheckout', 'oidc', 'ingressAddress', 'ingressCaFile'], ['pullSecretFile', 'frozenRunUrls'])
  exact(config.liveBaseline, ['kubelet', 'containerd'])
  exact(config.oidc, ['clientId', 'clientSecretFile', 'caFile', 'testIdentitiesFile', 'subjectMappingsFile'])
  for (const [key, value] of Object.entries(config)) if (!['forbiddenServers', 'liveBaseline', 'oidc', 'frozenRunUrls'].includes(key)) text(value)
  for (const value of [...Object.values(config.liveBaseline), ...Object.values(config.oidc)]) text(value)
  if (!Array.isArray(config.forbiddenServers)) stop('config', 'forbiddenServers') // guard: config-forbidden
  if (config.forbiddenServers.length === 0) stop('config', 'forbiddenServers empty') // guard: config-forbidden-empty
  kubeconfigPath(config.kubeconfig)
  if (Object.hasOwn(config, 'frozenRunUrls')) {
    // Q9 (procedure): run URLs equal the frozen identity. Exactly the three published roles.
    exact(config.frozenRunUrls, ['C1', 'C1R', 'P1'])
    if (Object.values(config.frozenRunUrls).some((url) => typeof url !== 'string' || !/^https:\/\/github\.com\/openkubes\/[A-Za-z0-9._-]+\/actions\/runs\/[1-9][0-9]*$/.test(url))) stop('config', 'frozenRunUrls') // guard: config-run-urls
  }
  config.forbiddenServers.forEach(text)
  if (!/^https:\/\/[^\s]+$/.test(config.expectedServer) || config.forbiddenServers.some((server) => !/^https:\/\/[^\s]+$/.test(server))) stop('config', 'server URL') // guard: config-url
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(config.oidc.clientId)) stop('config', 'clientId') // guard: config-client
  return config
}
export function suppliedFiles(config) {
  return [config.kubeconfig, config.releaseJson, config.identifiersJson, config.ingressCaFile,
    ...['clientSecretFile', 'caFile', 'testIdentitiesFile', 'subjectMappingsFile'].map((key) => config.oidc[key]),
    ...(config.pullSecretFile ? [config.pullSecretFile] : [])]
}
