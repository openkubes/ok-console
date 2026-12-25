import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalIdentityClient, protectedPrompt } from './localIdentityTransport.mjs'

export { LocalIdentityClient, protectedPrompt } from './localIdentityTransport.mjs'

const run = async () => {
  const args = process.argv.slice(2)
  const operation = args[0]
  const target = args[1]
  const allowed = new Set(['initialize','create','list','disable','recover'])
  if (!allowed.has(operation) || (operation !== 'list' && (!target || target.startsWith('--')))) throw new Error('Usage: localIdentity.mjs initialize|create|list|disable|recover [username-or-id] --admin NAME [--console-reader]')
  const adminIndex = args.indexOf('--admin')
  const admin = args[adminIndex + 1]
  if (adminIndex < 0 || !admin || admin.startsWith('--')) throw new Error('A named --admin is required.')
  const permitted = operation === 'list' ? [operation] : [operation,target]
  permitted.push('--admin',admin)
  if (operation === 'create') permitted.push('--console-reader')
  if (args.length !== permitted.length || args.some((arg) => !permitted.includes(arg))) throw new Error('Unexpected options; credential flags are prohibited.')
  const client = new LocalIdentityClient({ origin: process.env.OK_CONSOLE_ORIGIN, ca: await readFile(process.env.OK_CONSOLE_LOCAL_TLS_CA_FILE) })
  let password = await protectedPrompt('Administrator password')
  try {
    const exceptional = operation === 'initialize' || operation === 'recover'
    // Ordinary Local sign-in requires the administrator's current authenticator (TOTP) code.
    const second = exceptional ? {} : { code: await protectedPrompt('Authenticator code') }
    await client.request(exceptional ? '/api/console/v0/auth/local' : '/api/console/v0/local-identity/login', {
      username: admin, password, ...second, ...(exceptional ? { reason: operation === 'initialize' ? 'Attended ordinary-local administrator initialization' : 'Attended offline local-administrator recovery' } : {}),
    })
    password = ''
    const input = operation === 'disable' ? { id: target } : { username: target, consoleReader: operation === 'create' }
    if (['initialize','create','recover'].includes(operation)) {
      input.password = await protectedPrompt('New account password (15+ characters)')
      const confirmation = await protectedPrompt('Confirm new account password')
      if (input.password !== confirmation) throw new Error('Passwords did not match.')
    }
    const result = await client.request(`/api/console/v0/local-identity/${operation}`, operation === 'list' ? undefined : input)
    delete input.password
    // Only explicit public account fields reach stdout.
    const safe = (row) => ({ id: row.id, username: row.username, enabled: row.enabled, administrator: row.administrator })
    process.stdout.write(JSON.stringify(result.users ? { users: result.users.map(safe) } : { user: safe(result.user) }, null, 2) + '\n')
  } finally { password = ''; await client.close() }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(() => { process.stderr.write('Local identity command failed. Check configuration, authorization and audit evidence.\n'); process.exitCode = 1 })
}
