// Managed, authenticated Chromium demo on the functional fixture profile.
import { execFile as execFileCallback } from 'node:child_process'
import { once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { bffPort, pgPort, prepareDatabase, prepareWorkspace, privateDirectory, workspacePath } from './workspace.mjs'

import { launchTrustedChromium } from './browser-trust.mjs'
import { recoverDemo, startSupervisedDatabase } from './recovery.mjs'
import { loadPrivateRuntime } from './private-runtime.mjs'

const execFile = promisify(execFileCallback)
const STOP = 'OKAI-FUNCTIONAL-STOP/1\n'
const STOPPED = 'OKAI-FUNCTIONAL-STOPPED/1\n'
const controlPath = (root) => join(root, 'demo.sock')

export const demoCookies = ({ origin, cookie, csrfToken }) => [
  { name: '__Host-ok_console_session', value: cookie.split('=').slice(1).join('='), url: origin, secure: true, httpOnly: true, sameSite: 'Lax' },
  { name: '__Host-ok_console_csrf', value: csrfToken, url: origin, secure: true, sameSite: 'Strict' },
]

function receiveLine(socket, accept, timeout) {
  let message = ''
  socket.setTimeout(timeout, () => socket.destroy())
  socket.on('data', (bytes) => {
    message += bytes.toString('ascii')
    if (message.length > 64) socket.destroy()
    else if (message.endsWith('\n')) {
      socket.pause()
      accept(message)
    }
  })
}

async function ownControl(root, stop) {
  const waiting = new Set()
  const open = new Set()
  const server = createServer((socket) => {
    open.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => { open.delete(socket); waiting.delete(socket) })
    receiveLine(socket, (message) => {
      if (message !== STOP) return socket.destroy()
      waiting.add(socket)
      stop()
    }, 30_000)
  })
  server.listen(controlPath(root))
  await once(server, 'listening')
  return async (success) => {
    const closed = new Promise((done) => server.close(done))
    for (const socket of open) {
      if (waiting.has(socket)) socket.end(success ? STOPPED : 'OKAI-FUNCTIONAL-STOP-FAILED/1\n')
      else socket.destroy()
    }
    await closed
  }
}

async function stopDemo(root) {
  try {
    await privateDirectory(root)
    const info = await lstat(controlPath(root))
    if (!info.isSocket() || info.uid !== process.getuid()) throw new Error('Unexpected demo control file.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    console.log('No managed Ask OKAI demo is running.')
    return
  }
  await new Promise((done, reject) => {
    const socket = createConnection(controlPath(root))
    socket.once('connect', () => socket.write(STOP))
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('The demo did not confirm shutdown.')))
    receiveLine(socket, (message) => {
      socket.destroy()
      if (message === STOPPED) done()
      else reject(new Error('The demo could not confirm resource cleanup.'))
    }, 30_000)
  })
  console.log('Ask OKAI demo stopped.')
}

async function demoStatus(root) {
  try { await privateDirectory(root) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    console.log('Ask OKAI is stopped.')
    return
  }
  await new Promise((resolveStatus, reject) => {
    const socket = createConnection(controlPath(root))
    socket.setTimeout(1000, () => socket.destroy(new Error('Demo status probe timed out.')))
    socket.once('connect', () => {
      socket.destroy()
      console.log(`Ask OKAI launcher is active. When ready, open https://127.0.0.1:${bffPort}/#/ask-okai`)
      resolveStatus()
    })
    socket.once('error', (error) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        console.log(error.code === 'ENOENT' ? 'Ask OKAI is stopped.' : 'Ask OKAI was interrupted. Use make okai-recover.')
        resolveStatus()
      } else reject(error)
    })
  })
}

async function build(signal, policySHA256 = '') {
  const vite = fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url))
  const { stdout, stderr } = await execFile(process.execPath,
    [vite, 'build', '--mode', 'okai-fixture', '--outDir', 'dist-okai-functional'],
    { signal, timeout: 30_000, env: { ...process.env, VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'oidc',
      VITE_CONSOLE_PUBLIC_DEMO: 'false', VITE_OKAI_POLICY_SHA256: policySHA256 } })
  process.stdout.write(stdout)
  process.stderr.write(stderr)
}

let hint = 'See scripts/okai-functional/README.md.'

async function run(root, { recorded = false, mock = false } = {}) {
  hint = 'Use a development shell for the functional demo.'
  if (process.env.NODE_ENV === 'production') throw new Error('Functional demo requires development.')
  hint = 'Install the local repository dependencies with Node 24.'
  const { close, createFunctionalBff, listen } = await import('./server.mjs')
  hint = 'Run make okai-setup with OKAI_CHECKOUT before selecting the local profile.'
  const privateRuntime = mock ? undefined : await loadPrivateRuntime()
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  let release, postgres, runtime, browser, provider, clean = false
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    hint = 'Check the private demo workspace. Use make okai-stop for an active demo or make okai-recover after an interruption.'
    await privateDirectory(root, { create: true })
    release = await ownControl(root, stop)
    signal.throwIfAborted()
    hint = 'Check the installed Ollama app and pinned model files. The demo starts its own verified instance.'
    if (!mock) {
      provider = await privateRuntime.startDedicatedProvider(root, signal, new URL('./workspace.mjs', import.meta.url).href)
      console.log('The dedicated Ollama provider is ready. Generation starts when you submit an investigation.')
    }
    hint = 'Build the fixture frontend. Run pnpm install --frozen-lockfile with Node 24 if dependencies are missing.'
    await build(signal, privateRuntime?.POD_STATUS_POLICY.sha256)
    hint = 'Check the private fixture workspace, OpenSSL and the native PostgreSQL 17 installation.'
    const fixture = await prepareWorkspace(root)
    signal.throwIfAborted()
    hint = `Check fixture PostgreSQL on loopback port ${pgPort}. See the private postgres.log.`
    postgres = await startSupervisedDatabase(root, fixture)
    const stopped = once(signal, 'abort')
    await prepareDatabase(root, fixture, postgres, signal)
    hint = `Check the fixture session database and that loopback port ${bffPort} is free.`
    runtime = await createFunctionalBff({ directory: fixture.directory, port: bffPort,
      privateRuntime, transport: provider?.transport, recorded })
    if (!await runtime.sessionRuntime.ready()) throw new Error('Fixture database unavailable.')
    await listen(runtime)
    const session = await runtime.issueFixtureSession()
    signal.throwIfAborted()
    hint = 'Check Chromium. Install it with pnpm exec playwright install chromium if needed.'
    const { chromium } = await import('@playwright/test')
    browser = await launchTrustedChromium(chromium, runtime.certificate, {
      headless: false, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    })
    const { context } = browser
    context.once('close', stop)
    await context.route('**/*', (route) => new URL(route.request().url()).origin === runtime.origin ? route.continue() : route.abort())
    await context.addCookies(demoCookies(session))
    hint = 'Check that Chromium can open the local Console over HTTPS.'
    const page = context.pages()[0]
    await page.goto(runtime.origin + '/#/ask-okai')
    await page.getByRole('combobox', { name: 'Investigation scenario' }).waitFor({ timeout: 8000 })
    signal.throwIfAborted()
    console.log('Ask OKAI synthetic fixture demo is running at ' + runtime.origin + '.')
    await Promise.race([
      stopped, postgres.exited.then(() => { throw new Error('Fixture PostgreSQL exited.') }),
      ...(provider ? [provider.exited.then(() => { throw new Error('Dedicated Ollama exited.') })] : []),
    ])
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    try {
      try {
        try { await browser?.close() } finally { if (runtime) await close(runtime) }
      } finally {
        try { await postgres?.stop() } finally { await provider?.stop() }
      }
      clean = true
    } finally {
      try { await release?.(clean) } finally {
        process.removeListener('SIGINT', stop)
        process.removeListener('SIGTERM', stop)
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.umask(0o077)
  try {
    if (process.argv[2] === 'stop') {
      hint = 'The private demo control socket could not confirm shutdown. No PID-based stop was attempted.'
      await stopDemo(workspacePath())
    } else if (process.argv[2] === 'status') {
      await demoStatus(workspacePath())
    } else if (process.argv[2] === 'recover') {
      hint = 'Recovery refused. An active or ambiguous socket or database must be reconciled before retrying. No process was signaled.'
      console.log(await recoverDemo(workspacePath(), controlPath(workspacePath()))
        ? 'Archived the interrupted demo control socket.'
        : 'No interrupted demo socket to recover.')
    } else if (process.argv[2] === 'build') {
      hint = 'Run pnpm install --frozen-lockfile with Node 24 and verify the fixture build.'
      await build()
    } else if (process.argv[2] === 'start-mock') await run(workspacePath(), { mock: true })
    else if (process.argv[2] === 'start') await run(workspacePath())
    else if (process.argv[2] === 'start-recorded') await run(workspacePath(), { recorded: true })
    else throw new Error('Unsupported action.')
  } catch {
    console.error('Ask OKAI: ' + hint)
    process.exitCode = 1
  }
}
