import https from 'node:https'
import { emitKeypressEvents } from 'node:readline'

// No password flags, environment variables, cookie files or database access.
export class LocalIdentityClient {
  constructor({ origin, ca }) {
    const url = new URL(origin)
    if (url.origin !== origin || url.protocol !== 'https:' || !['127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('An exact HTTPS loopback origin is required.')
    this.origin = origin
    this.ca = ca
    this.cookies = new Map()
  }
  async request(path, body) {
    const method = body === undefined ? 'GET' : body === null ? 'DELETE' : 'POST'
    const payload = body ? JSON.stringify(body) : undefined
    const csrf = this.cookies.get('__Host-ok_console_csrf')
    return new Promise((resolveRequest, reject) => {
      const fail = () => reject(new Error('Local identity request failed; no credential details are available.'))
      const request = https.request(new URL(path, this.origin), {
        method, ca: this.ca, rejectUnauthorized: true, timeout: 10000,
        headers: { Origin: this.origin, Accept: 'application/json', 'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        },
      }, (response) => {
        let size = 0
        const chunks = []
        response.on('data', (chunk) => { size += chunk.length; if (size > 262144) { response.destroy(); fail() } else chunks.push(chunk) })
        response.on('error', fail)
        response.on('end', () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) return fail()
          for (const header of response.headers['set-cookie'] ?? []) {
            const [pair] = header.split(';')
            const index = pair.indexOf('=')
            const name = pair.slice(0,index)
            if (['__Host-ok_console_session','__Host-ok_console_csrf'].includes(name)) this.cookies.set(name, pair.slice(index+1))
          }
          try { resolveRequest(size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch { fail() }
        })
      })
      request.on('error', fail)
      request.on('timeout', () => request.destroy())
      request.end(payload)
    })
  }
  async close() {
    try { if (this.cookies.size) await this.request('/api/console/v0/auth/session', null) } finally { this.cookies.clear() }
  }
}
// One keypress of a protected prompt. Enter arrives as CR ('return') or LF ('enter') depending on the terminal; both
// submit. An empty answer is never submitted, so an Enter still buffered from pasting the command cannot skip a prompt.
export const promptKey = (input, text, key = {}) => {
  if (key.ctrl && key.name === 'c') return { input: '', cancel: true }
  if (key.name === 'return' || key.name === 'enter') return { input, done: input.length > 0 }
  if (key.name === 'backspace') return { input: input.slice(0, -1) }
  if (text && !key.ctrl && !key.meta && ![...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
    Buffer.byteLength(input + text) <= 256) return { input: input + text }
  return { input }
}

export const protectedPrompt = async (label) => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('An attended terminal is required.')
  emitKeypressEvents(process.stdin)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  return new Promise((done, reject) => {
    let input = ''
    const finish = (error) => {
      process.stdin.off('keypress', onKey)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdout.write('\n')
      if (error) { input = ''; reject(error) } else done(input)
    }
    const onKey = (text, key = {}) => {
      const step = promptKey(input, text, key)
      if (step.cancel) return finish(new Error('Cancelled.'))
      input = step.input
      if (step.done) finish()
    }
    process.stdin.on('keypress', onKey)
    process.stdout.write(`${label}: `)
  })
}
