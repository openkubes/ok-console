// An independent process keeps the child handle across launcher SIGKILL.
// IPC loss is sufficient to shut down only the PostgreSQL process this owner started.
import { startDatabase } from './workspace.mjs'

const [root, postgres, data, rawPort] = process.argv.slice(2)
if (!process.send || !process.connected) process.exit(1)

const stop = new Promise((resolve) => {
  process.once('disconnect', resolve)
  process.once('SIGINT', resolve)
  process.once('SIGTERM', resolve)
})

let owned
try {
  owned = await startDatabase(root, { tools: { postgres }, data, port: Number(rawPort) })
  if (process.connected) process.send('spawned')
  await Promise.race([stop, owned.exited])
} finally {
  await owned?.stop()
  if (process.connected) process.disconnect()
}
