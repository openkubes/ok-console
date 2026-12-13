import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const local = fileURLToPath(new URL('../../.okai-dev/', import.meta.url))
const config = join(local, 'runtime.json')
const expectedCore = '8f1df05d144dd136934eadafba3f138e3664c31a'
const commitID = /^[a-f0-9]{40}$/
const contract = 'okai-console-local-runtime/v1'
const git = (checkout, ...args) => execFileSync('git', ['--no-replace-objects', '-C', checkout, ...args],
  { encoding: 'utf8', timeout: 15_000 }).trim()

const readInstalled = async (directory) => {
  const module = await import(pathToFileURL(join(directory, 'integration/console/runtime/index.mjs')).href)
  if (module.runtimeContract !== contract || module.POD_STATUS_POLICY?.id !== 'openkubes.okai.reasoning-policy/pod-status/v1'
    || !/^[a-f0-9]{64}$/.test(module.POD_STATUS_POLICY.sha256)) {
    throw new Error('Unsupported private OKAI runtime contract.')
  }
  return module
}

export async function setupPrivateRuntime(checkout, ref = 'HEAD') {
  if (!isAbsolute(checkout) || (ref !== 'HEAD' && !commitID.test(ref))) {
    throw new Error('Use an absolute OKAI_CHECKOUT and an optional full OKAI_RUNTIME_REF commit.')
  }
  checkout = await realpath(checkout)
  if (git(checkout, 'rev-parse', '--show-toplevel') !== checkout) throw new Error('Select the ok-ai checkout root.')
  const revision = git(checkout, 'rev-parse', ref + '^{commit}')
  if (!commitID.test(revision) || git(checkout, 'rev-parse', revision + ':packages/reasoning-core') !== expectedCore) {
    throw new Error('The checkout does not contain the accepted Reasoning Core tree.')
  }
  await mkdir(local, { recursive: true, mode: 0o700 })
  if (!(await lstat(local)).isDirectory()) throw new Error('Private runtime directory must be local and regular.')
  const installed = join(local, 'runtime-' + revision)
  const stage = await mkdtemp(join(local, 'prepare-'))
  try {
    const archive = join(stage, 'runtime.tar')
    const payload = join(stage, 'payload')
    await mkdir(payload, { mode: 0o700 })
    git(checkout, 'archive', '--format=tar', '--output=' + archive, revision,
      'packages/reasoning-core/LICENSE', 'packages/reasoning-core/package.json', 'packages/reasoning-core/src',
      'packages/reasoning-core/contracts', 'integration/console/runtime', 'integration/console/control-plane.mjs',
      'integration/console/control-plane-mock.mjs', 'integration/console/proposal-demo.mjs')
    execFileSync('tar', ['-xf', archive, '-C', payload], { timeout: 15_000 })
    await readInstalled(payload)
    if (await lstat(installed).catch((error) => { if (error.code !== 'ENOENT') throw error })) {
      execFileSync('diff', ['-qr', payload, installed], { timeout: 15_000 })
    } else await rename(payload, installed)
    const receipt = join(stage, 'runtime.json')
    await writeFile(receipt, JSON.stringify({ revision, contract }) + '\n', { mode: 0o600 })
    await rename(receipt, config)
  } finally { await rm(stage, { recursive: true, force: true }) }
  return revision
}

export async function loadPrivateRuntime() {
  const receipt = JSON.parse(await readFile(config, 'utf8'))
  if (!commitID.test(receipt.revision) || receipt.contract !== contract) throw new Error('Invalid private OKAI runtime selection.')
  return readInstalled(join(local, 'runtime-' + receipt.revision))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { OKAI_CHECKOUT, OKAI_RUNTIME_REF } = process.env
  if (OKAI_CHECKOUT) console.log('Private OKAI runtime pinned at ' + await setupPrivateRuntime(OKAI_CHECKOUT, OKAI_RUNTIME_REF))
}
