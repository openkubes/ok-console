import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadAccessProfile, readAccessCredential } from './profile.mjs'
import { readTarget } from './target.mjs'

const TIMEOUT_MS = 5000

export async function startTargetWorker(profileFile, expectedRevision, onUnavailable = () => {}) {
  const child = fork(fileURLToPath(import.meta.url), [profileFile], {
    env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const pending = new Map()
  let sequence = 0
  let closed = false
  let notifyReady
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Kubernetes target worker failed to start.')), TIMEOUT_MS)
    notifyReady = revision => {
      clearTimeout(timer)
      if (revision === expectedRevision) resolve()
      else reject(new Error('Kubernetes target worker rejected the access profile.'))
    }
  })
  const unavailable = () => {
    notifyReady()
    for (const request of pending.values()) request.fail()
    if (!closed) onUnavailable()
  }
  child.on('error', unavailable)
  child.once('exit', unavailable)
  child.once('disconnect', unavailable)
  child.on('message', message => {
    if (message?.ready) notifyReady(message.ready)
    else pending.get(message?.id)?.finish(message.result)
  })
  const close = async () => {
    if (closed) return
    closed = true
    unavailable()
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    await new Promise(resolve => {
      child.once('close', resolve)
      child.kill('SIGKILL')
    })
  }
  try { await ready } catch (error) { await close(); throw error }
  const read = (operation, limit) => new Promise((resolve, reject) => {
    const failure = () => reject(new Error('Kubernetes target worker is unavailable.'))
    if (!child.connected || pending.size >= limit) return failure()
    const id = ++sequence
    const finish = result => {
      pending.delete(id)
      clearTimeout(timer)
      if (!result) failure()
      else resolve(result)
    }
    const timer = setTimeout(() => finish(), TIMEOUT_MS)
    pending.set(id, { finish, fail: () => finish() })
    child.send({ id, operation }, error => { if (error) finish() })
  })
  return {
    close,
    alive: () => !closed && child.connected && child.exitCode === null && child.signalCode === null,
    read: operation => read(operation, 8),
    // Keep room for the activation's single shared probe under ordinary request load.
    probe: () => read({ kind: 'discovery', resource: '/version' }, 9),
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const profile = await loadAccessProfile(process.argv[2])
  await readAccessCredential(profile)
  process.on('disconnect', () => process.exit(0))
  process.on('message', async ({ id, operation }) => {
    let result
    try { result = await readTarget(profile, operation) } catch { /* No upstream error details cross the worker boundary. */ }
    if (process.connected) process.send({ id, result }, () => {})
  })
  process.send({ ready: profile.revision })
}
