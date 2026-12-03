import { spawnSync } from 'node:child_process'
import { CONSOLE_IMAGE, deploymentImage, expectedDigestsPath, isRecord, overlays, parse, requireReleasedRecovery, validateOverlayPin } from './recovery-image.mjs'

const repository = CONSOLE_IMAGE

const render = (overlay, cwd) => {
  const result = spawnSync('kubectl', ['kustomize', overlay], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || `Failed to render ${overlay}.`)
  return result.stdout
}

const replaceExactlyOnce = (manifest, placeholder, value) => {
  const occurrences = manifest.split(placeholder).length - 1
  if (occurrences !== 1) throw new Error(`${placeholder} must occur exactly once; found ${occurrences}.`)
  return manifest.replace(placeholder, value)
}

export async function renderRecovery(expectedDigests, values, root = '.') {
  requireReleasedRecovery(expectedDigests)
  const prepare = async (name, replacements) => {
    const overlay = `deploy/kubernetes/overlays/${name}`
    const image = deploymentImage(expectedDigests[name])
    await validateOverlayPin(name, expectedDigests, root)
    let manifest = render(overlay, root)
    for (const [placeholder, value] of Object.entries(replacements)) {
      manifest = replaceExactlyOnce(manifest, placeholder, value)
    }
    if (/REPLACE_[A-Z_]+/.test(manifest)) {
      throw new Error(`Rendered ${overlay} contains an unresolved recovery placeholder.`)
    }
    // Inspect real Pod specs only, so an image string elsewhere (a ConfigMap value, an annotation) cannot stand in.
    const objects = parse('yaml', manifest, `Rendered ${overlay} is not valid YAML.`)
    const podSpecs = objects.map((o) => o?.kind === 'Pod' ? o.spec : o?.kind === 'CronJob' ? o.spec?.jobTemplate?.spec?.template?.spec : o?.spec?.template?.spec)
      .filter(isRecord)
    const containers = podSpecs.flatMap((spec) => [...(spec.initContainers ?? []), ...(spec.containers ?? [])])
    const isConsole = (reference) => typeof reference === 'string'
      && (reference === repository || reference.startsWith(`${repository}@`) || reference.startsWith(`${repository}:`))
    const consoleImages = containers.map((c) => c?.image).filter(isConsole)
    // The app container is identified by name, so a sidecar carrying the approved image cannot stand in for it.
    const deployments = objects.filter((o) => o?.kind === 'Deployment' && o.metadata?.name === 'ok-console')
    const app = deployments.flatMap((o) => (o.spec?.template?.spec?.containers ?? []).filter((c) => c?.name === 'console'))
    if (deployments.length !== 1 || deployments[0].metadata?.namespace !== 'openkubes-console' || app.length !== 1 || app[0].image !== image || consoleImages.some((reference) => reference !== image)) {
      throw new Error(`Rendered ${overlay} does not run exactly the linux/amd64 child in ${expectedDigestsPath}.`)
    }
    return manifest
  }

  const bootstrapManifest = await prepare(overlays.bootstrap, {
    REPLACE_BOOTSTRAP_RECOVERY_EPOCH: values.bootstrapEpoch,
    REPLACE_BOOTSTRAP_AUTHORIZATION_REVISION: values.bootstrapAuthorizationRevision,
  })
  const postRecoveryManifest = await prepare(overlays.postRecovery, {
    REPLACE_POST_RECOVERY_EPOCH: values.postRecoveryEpoch,
    REPLACE_POST_RECOVERY_AUTHORIZATION_REVISION: values.postRecoveryAuthorizationRevision,
  })

  function imageDigests() {
    return Object.fromEntries(Object.entries(overlays).map(([phase, name]) => [phase, {
      overlay: name, image: expectedDigests[name].image, platforms: expectedDigests[name].platforms,
      ...(expectedDigests[name].provenance ? { provenance: expectedDigests[name].provenance } : {}),
    }]))
  }

  return { bootstrapManifest, postRecoveryManifest, imageDigests: imageDigests() }
}

