import { fork } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rename, rmdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pgPort, privateDirectory } from './workspace.mjs'
import { loadPrivateRuntime } from './private-runtime.mjs'

export async function startSupervisedDatabase(root, { tools, data, port }) {
  const child = fork(fileURLToPath(new URL('./postgres-owner.mjs', import.meta.url)),
    [root, tools.postgres, data, String(port)], { detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  let running = true
  let finish
  const exited = new Promise((resolve) => { finish = resolve })
  try {
    await new Promise((resolve, reject) => {
      const gone = () => {
        running = false
        finish()
        reject(new Error('Fixture PostgreSQL owner exited.'))
      }
      child.once('error', gone)
      child.once('exit', gone)
      child.once('message', (message) => {
        if (message === 'spawned') resolve()
        else reject(new Error('Unexpected PostgreSQL owner reply.'))
      })
    })
  } catch (error) {
    if (child.connected) child.disconnect()
    throw error
  }
  return {
    running: () => running && child.connected,
    exited,
    async stop() {
      if (child.connected) child.disconnect()
      await exited
      try {
        await lstat(join(data, 'postmaster.pid'))
        throw new Error('Fixture PostgreSQL shutdown could not be confirmed.')
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    },
  }
}

function assertStaleSocket(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.setTimeout(1000, () => socket.destroy(new Error('Demo socket probe timed out.')))
    socket.once('connect', () => socket.destroy(new Error('The demo is running. Use make okai-functional-stop.')))
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve()
      else reject(error)
    })
  })
}

// Recover only a refused socket in the private workspace after database cleanup.
// A live or ambiguous PostgreSQL process always requires operator reconciliation.
export async function recoverDemo(root, socket) {
  let original
  try {
    await privateDirectory(root)
    original = await lstat(socket)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!original.isSocket() || original.uid !== process.getuid()) throw new Error('Unexpected demo control file.')
  const lock = join(root, '.recover')
  await mkdir(lock, { mode: 0o700 })
  try {
    await assertStaleSocket(socket)
    for (const path of ['fixture/database/postmaster.pid', 'fixture/database/postmaster.pid.tmp', `.s.PGSQL.${pgPort}.lock`]) {
      try {
        await lstat(join(root, path))
        throw new Error('Database ownership is still active or ambiguous.')
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const fixture = join(root, 'fixture')
    const recorded = await lstat(join(fixture, 'recorded-v2-active')).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (recorded) (await loadPrivateRuntime()).recoverRecordedStore(fixture)
    const archive = await mkdtemp(join(root, 'interrupted-'))
    const check = await lstat(socket)
    if (!check.isSocket() || check.dev !== original.dev || check.ino !== original.ino || check.uid !== original.uid) {
      throw new Error('Control socket changed during recovery.')
    }
    await rename(socket, join(archive, 'demo.sock'))
    return true
  } finally { await rmdir(lock) }
}
