// Safety helpers of the disposable federated lab: credential redaction and bounded process-group shutdown.
import { createServer } from 'node:net'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Replaces every given secret, JWT and bearer value, and credential-named fields, in strings and JSON-able values. */
export const createRedactor = secrets => value => {
  if (value === undefined) return undefined
  let text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of secrets().filter(item => typeof item === 'string' && item.length >= 6)) text = text.split(secret).join('[redacted]')
  text = text.replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, '[redacted-jwt]').replace(/(Bearer\s+)[^\s"]+/gi, '$1[redacted]')
    .replace(/("?(?:token|password|secret|client-key-data|id-token|refresh-token)"?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1[redacted]')
  if (typeof value === 'string') return text
  try { return JSON.parse(text) } catch { return text }
}

const alive = pid => { try { process.kill(-pid, 0); return true } catch { return false } }

/** SIGTERM to each process group, up to termMs to exit, then SIGKILL. Returns the groups still alive (should be none). */
export const stopProcessGroups = async (pids, { termMs = 5000, killMs = 2000 } = {}) => {
  const groups = pids.filter(Boolean)
  for (const pid of groups) { try { process.kill(-pid, 'SIGTERM') } catch { /* gone */ } }
  for (let waited = 0; waited < termMs && groups.some(alive); waited += 100) await sleep(100)
  for (const pid of groups.filter(alive)) { try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } }
  for (let waited = 0; waited < killMs && groups.some(alive); waited += 100) await sleep(100)
  return groups.filter(alive)
}

export const portFree = port => new Promise(resolve => {
  const server = createServer(); server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
})
