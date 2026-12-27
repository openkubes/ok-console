// App Catalog M2 §5: the Helm v4.3.3 CLI, one process at a time, no shell, bounded output, per-operation directory.
//
// Phase A (render) runs without any Kubernetes credential: KUBECONFIG=/dev/null, no HELM_KUBE* variable, Helm's homes
// inside the operation directory, no plugins. Phase B (execute and release reads) gets the user's token only through
// HELM_KUBETOKEN, never as an argument. Every mutating command passes --no-hooks. Helm errors are classified into codes;
// raw Helm output is never returned, logged or stored.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const HELM_VERSION = 'v4.3.3'
export const INSTALL_DEADLINE_MS = 390_000
export const UNINSTALL_DEADLINE_MS = 210_000
export const RENDER_DEADLINE_MS = 60_000
export const READ_DEADLINE_MS = 30_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_ERROR_BYTES = 16 * 1024
export const DEPLOYMENT_LABEL = 'catalog.openkubes.io/deployment'

export class HelmError extends Error {
  constructor(code, message, { exitCode = null, killed = false } = {}) {
    super(message)
    this.name = 'HelmError'
    this.code = code
    this.exitCode = exitCode
    this.killed = killed
  }
}

// Maps Helm's error text to a code. The text itself never leaves this module.
export function classify(stderr) {
  const text = String(stderr)
  if (/release: not found/i.test(text)) return 'RELEASE_NOT_FOUND'
  if (/\bforbidden\b/i.test(text)) return 'FORBIDDEN'
  if (/\bUnauthorized\b/.test(text)) return 'UNAUTHORIZED'
  if (/another operation \(install\/upgrade\/rollback\) is in progress/i.test(text)) return 'RELEASE_PENDING'
  if (/has no deployed releases/i.test(text)) return 'RELEASE_NOT_DEPLOYED'
  if (/cannot re-use a name|already exists/i.test(text)) return 'ALREADY_EXISTS'
  if (/\bconflict/i.test(text)) return 'CONFLICT'
  if (/admission webhook|denied the request|ValidatingAdmissionPolicy/i.test(text)) return 'ADMISSION_DENIED'
  if (/context deadline exceeded|timed out waiting|timeout/i.test(text)) return 'HELM_TIMEOUT'
  if (/rollback/i.test(text) && /fail/i.test(text)) return 'ROLLBACK_FAILED'
  if (/parse error|template:|YAML parse|error converting YAML|execution error/i.test(text)) return 'RENDER_FAILED'
  return 'HELM_FAILED'
}

// One Helm process at a time; at most `queue` callers wait, each at most `waitMs`.
export function createGate({ queue = 4, waitMs = 15_000 } = {}) {
  let busy = false
  const waiting = []
  const release = () => {
    const next = waiting.shift()
    if (next) { clearTimeout(next.timer); next.resolve() } else busy = false
  }
  return {
    async run(task) {
      if (busy) {
        if (waiting.length >= queue) throw new HelmError('CATALOG_BUSY', 'Another catalog operation is running.')
        await new Promise((resolve, reject) => {
          const entry = { resolve, timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(entry), 1)
            reject(new HelmError('CATALOG_BUSY', 'Another catalog operation is running.'))
          }, waitMs) }
          entry.timer.unref?.()
          waiting.push(entry)
        })
      } else busy = true
      try { return await task() } finally { release() }
    },
    get busy() { return busy },
  }
}

export function createHelm({ binary = process.env.OK_CONSOLE_HELM_BINARY || 'helm', workRoot, gate = createGate(), now = () => Date.now() } = {}) {
  if (!workRoot) throw new Error('createHelm needs a work directory.')

  // A fresh directory per operation, removed by the caller through `dispose`.
  async function workspace() {
    await mkdir(workRoot, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(workRoot, 'op-'))
    for (const name of ['home', 'cache', 'config', 'data', 'tmp']) await mkdir(join(dir, name), { mode: 0o700 })
    return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
  }

  // The root filesystem is read-only: Helm's homes and temporary files stay in the operation directory.
  const baseEnv = (dir) => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: join(dir, 'home'), TMPDIR: join(dir, 'tmp'), KUBECONFIG: '/dev/null',
    HELM_CACHE_HOME: join(dir, 'cache'), HELM_CONFIG_HOME: join(dir, 'config'), HELM_DATA_HOME: join(dir, 'data'),
    HELM_PLUGINS: join(dir, 'no-plugins'), HELM_DRIVER: 'secret', HELM_NO_PLUGINS: '1' })

  // Phase B credential environment. The CA is written to the operation directory; the token is only in the env.
  async function credentialEnv(dir, { apiServer, ca, token, namespace }) {
    if (!apiServer || !ca || !token || !namespace) throw new HelmError('CREDENTIAL_MISSING', 'The personal credential is incomplete.')
    const caFile = join(dir, 'api-ca.crt')
    await writeFile(caFile, ca, { mode: 0o600 })
    return { HELM_KUBEAPISERVER: apiServer, HELM_KUBECAFILE: caFile, HELM_KUBETOKEN: token, HELM_NAMESPACE: namespace }
  }

  // Runs one process within the gate. Returns stdout; throws HelmError with a classified code.
  function exec(args, env, { deadlineMs, maxBytes = MAX_OUTPUT_BYTES, onStart } = {}) {
    return gate.run(() => new Promise((resolve, reject) => {
      const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
      const out = []
      const err = []
      let outBytes = 0
      let errBytes = 0
      let killed = null
      const kill = (reason) => { if (!killed) { killed = reason; child.kill('SIGKILL') } }
      const timer = setTimeout(() => kill('deadline'), deadlineMs)
      onStart?.(now())
      child.stdout.on('data', chunk => { outBytes += chunk.length; if (outBytes > maxBytes) kill('output'); else out.push(chunk) })
      child.stderr.on('data', chunk => { if (errBytes < MAX_ERROR_BYTES) { err.push(chunk); errBytes += chunk.length } })
      child.on('error', () => { clearTimeout(timer); reject(new HelmError('HELM_UNAVAILABLE', 'The Helm binary could not be started.')) })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (killed === 'deadline') reject(new HelmError('HELM_DEADLINE', 'Helm was stopped at the hard deadline.', { killed: true }))
        else if (killed === 'output') reject(new HelmError('OUTPUT_TOO_LARGE', 'Helm output exceeded the limit.', { killed: true }))
        else if (code !== 0) {
          const kind = classify(Buffer.concat(err).toString('utf8'))
          reject(new HelmError(kind, `Helm failed (${kind}).`, { exitCode: code }))
        } else resolve(Buffer.concat(out).toString('utf8'))
      })
    }))
  }

  return {
    workspace,
    // Phase A: `helm template` without any credential. `apiVersions` are the cluster's group/versions.
    async render(dir, { release, chartDir, namespace, valuesFiles = [], kubeVersion, apiVersions = [] }) {
      const args = ['template', release, chartDir, '--namespace', namespace, '--kube-version', kubeVersion]
      for (const file of valuesFiles) args.push('-f', file)
      if (apiVersions.length) args.push('--api-versions', apiVersions.join(','))
      return exec(args, baseEnv(dir), { deadlineMs: RENDER_DEADLINE_MS, maxBytes: 512 * 1024 })
    },
    // Phase B: install, upgrade or uninstall of the confirmed chart with the user's token.
    async execute(dir, { action, release, chartDir, namespace, deploymentId, credential, onStart }) {
      const env = { ...baseEnv(dir), ...(await credentialEnv(dir, { ...credential, namespace })) }
      let args
      if (action === 'install' || action === 'upgrade') {
        args = [action, release, chartDir, '--no-hooks', '--server-side=true', '--wait=legacy', '--rollback-on-failure',
          '--timeout', '3m', '--labels', `${DEPLOYMENT_LABEL}=${deploymentId}`]
      } else if (action === 'uninstall') {
        args = ['uninstall', release, '--no-hooks', '--wait=legacy', '--cascade=foreground', '--timeout', '3m']
      } else throw new HelmError('ACTION_INVALID', 'Unknown Helm action.')
      return exec(args, env, { deadlineMs: action === 'uninstall' ? UNINSTALL_DEADLINE_MS : INSTALL_DEADLINE_MS, onStart })
    },
    // Phase B reads (release history, manifest and hooks of one revision). `null` history means no release.
    async history(dir, { release, namespace, credential, deadlineMs = READ_DEADLINE_MS }) {
      const env = { ...baseEnv(dir), ...(await credentialEnv(dir, { ...credential, namespace })) }
      try {
        const text = await exec(['history', release, '--max', '256', '-o', 'json'], env, { deadlineMs })
        const parsed = JSON.parse(text)
        if (!Array.isArray(parsed)) throw new HelmError('HELM_OUTPUT', 'Unexpected Helm history output.')
        return parsed.map(item => ({ revision: Number(item.revision), status: String(item.status ?? ''), chart: String(item.chart ?? ''),
          appVersion: String(item.app_version ?? ''), updated: String(item.updated ?? '') })).sort((a, b) => a.revision - b.revision)
      } catch (error) {
        if (error instanceof HelmError && error.code === 'RELEASE_NOT_FOUND') return null
        if (error instanceof SyntaxError) throw new HelmError('HELM_OUTPUT', 'Unexpected Helm history output.')
        throw error
      }
    },
    async manifest(dir, { release, namespace, revision, credential, deadlineMs = READ_DEADLINE_MS }) {
      const env = { ...baseEnv(dir), ...(await credentialEnv(dir, { ...credential, namespace })) }
      return exec(['get', 'manifest', release, '--revision', String(revision)], env, { deadlineMs, maxBytes: 512 * 1024 })
    },
    async hooks(dir, { release, namespace, revision, credential, deadlineMs = READ_DEADLINE_MS }) {
      const env = { ...baseEnv(dir), ...(await credentialEnv(dir, { ...credential, namespace })) }
      return exec(['get', 'hooks', release, '--revision', String(revision)], env, { deadlineMs, maxBytes: 512 * 1024 })
    },
    async version(dir) {
      return (await exec(['version', '--template', '{{ .Version }}'], baseEnv(dir), { deadlineMs: 10_000 })).trim()
    },
  }
}
