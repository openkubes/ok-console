import { execFile as execFileCallback, spawn } from 'node:child_process'
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const identity = 'okai-functional-fixture/v1\n'
const pgPort = 58677
const bffPort = 58676
const user = 'okai_fixture'
const database = 'okai_functional'
const secrets = { mode: 0o600, flag: 'wx' }

export function workspacePath() {
  return join(homedir(), '.okai-console-dev')
}

export async function privateDirectory(path, { create = false } = {}) {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error })
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('Use an owner-only directory for the OKAI fixture workspace.')
  }
}

async function privateText(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 32_768) {
      throw new Error('Unsafe fixture workspace file.')
    }
    return await file.readFile('utf8')
  } finally { await file.close() }
}

async function findPostgres() {
  const candidates = [
    join(homedir(), '.okai-functional-tools', 'postgres-17.12', 'bin'),
    '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@17/bin',
    '/usr/lib/postgresql/17/bin',
  ]
  for (const directory of candidates) {
    try {
      const pair = ['postgres', 'initdb'].map((name) => join(directory, name))
      for (const path of pair) {
        await access(path, constants.X_OK)
        if (!/\(PostgreSQL\) 17\./.test((await execFile(path, ['--version'], { timeout: 3000 })).stdout)) throw new Error()
      }
      return { postgres: pair[0], initdb: pair[1] }
    } catch { /* Try the next explicit native install. */ }
  }
  throw new Error('Install native PostgreSQL 17 for the demo. See scripts/okai-functional/README.md.')
}

export function certificate(directory) {
  return execFile('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=OKAI Functional Fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', join(directory, 'tls-key.pem'), '-out', join(directory, 'certificate.pem')], { timeout: 15_000 })
}

export async function prepareWorkspace(root, { port = pgPort } = {}) {
  const tools = await findPostgres()
  const directory = join(root, 'fixture')
  let exists = true
  try { await privateDirectory(directory) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    exists = false
  }
  if (!exists) {
    const stage = await mkdtemp(join(root, 'prepare-'))
    const password = randomBytes(24).toString('hex')
    const passwordFile = join(stage, 'init-password')
    await writeFile(passwordFile, password + '\n', secrets)
    try {
      await execFile(tools.initdb, ['--no-locale', '-A', 'scram-sha-256', '-U', user, '--pwfile=' + passwordFile,
        '-D', join(stage, 'database')], { timeout: 60_000 })
    } finally { await unlink(passwordFile) }
    await writeFile(join(stage, 'postgres-url'), 'postgresql://' + user + ':' + password + '@127.0.0.1:' + port + '/' + database + '\n', secrets)
    await writeFile(join(stage, 'envelope.json'), JSON.stringify({ fixture: randomBytes(32).toString('base64') }), secrets)
    await certificate(stage)
    await writeFile(join(stage, 'identity'), identity, secrets)
    await rename(stage, directory)
  }

  if (await privateText(join(directory, 'identity')) !== identity) throw new Error('Refusing to adopt a different fixture directory.')
  const data = join(directory, 'database')
  await privateDirectory(data)
  if ((await privateText(join(data, 'PG_VERSION'))).trim() !== '17') throw new Error('Unsupported fixture database version.')
  const url = new URL((await privateText(join(directory, 'postgres-url'))).trim())
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== String(port)
    || url.username !== user || !/^[a-f0-9]{48}$/.test(url.password) || url.pathname !== '/' + database || url.search || url.hash) {
    throw new Error('Fixture database identity differs.')
  }
  const key = createPrivateKey(await privateText(join(directory, 'tls-key.pem')))
  const cert = new X509Certificate(await privateText(join(directory, 'certificate.pem')))
  if (cert.ca || cert.publicKey.asymmetricKeyType !== 'rsa' || !cert.checkPrivateKey(key)
    || !cert.checkIP('127.0.0.1') || Date.parse(cert.validFrom) > Date.now()
    || Date.parse(cert.validTo) - Date.now() < 3600_000) {
    const stage = await mkdtemp(join(root, 'tls-'))
    await certificate(stage)
    for (const name of ['tls-key.pem', 'certificate.pem']) await rename(join(stage, name), join(directory, name))
    await rmdir(stage)
  }
  return { directory, tools, data, url, port }
}

// Hold the direct child handle. Signal only this process and wait for its exit.
export async function startDatabase(root, { tools, data, port }) {
  const log = await open(join(root, 'postgres.log'), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  let child
  try {
    const stat = await log.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error('Unsafe fixture database log.')
    child = spawn(tools.postgres, ['-D', data, '-h', '127.0.0.1', '-p', String(port), '-k', root,
      '-c', 'unix_socket_permissions=0700', '-c', 'max_connections=12'], { stdio: ['ignore', log.fd, log.fd] })
    const exited = new Promise((done) => {
      child.once('error', done)
      child.once('exit', done)
    })
    await once(child, 'spawn')
    return {
      running: () => child.exitCode === null && child.signalCode === null,
      exited,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT')
        await exited
      },
    }
  } finally { await log.close() }
}

export async function prepareDatabase(root, { data, url, port }, server, signal) {
  const { default: pg } = await import('pg')
  const settings = { host: root, port, user, password: url.password, connectionTimeoutMillis: 500, query_timeout: 2000 }
  const admin = new pg.Pool({ ...settings, database: 'postgres' })
  try {
    const deadline = performance.now() + 10_000
    while (true) {
      signal.throwIfAborted()
      if (!server.running()) throw new Error('Fixture PostgreSQL exited before readiness.')
      const verified = await admin.query('SHOW data_directory').catch(() => null)
      if (verified) {
        if (await realpath(verified.rows[0].data_directory) !== await realpath(data)) throw new Error('Unexpected PostgreSQL data directory.')
        break
      }
      if (performance.now() >= deadline) throw new Error('Fixture PostgreSQL startup timed out.')
      await delay(100, undefined, { signal })
    }
    if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount) {
      signal.throwIfAborted()
      await admin.query('CREATE DATABASE okai_functional')
    }
  } finally { await admin.end() }
  const pool = new pg.Pool({ ...settings, database })
  try {
    signal.throwIfAborted()
    await pool.query(await readFile(new URL('../../bff/security/postgres/001_console_sessions.sql', import.meta.url), 'utf8'))
  } finally { await pool.end() }
}

export { bffPort, pgPort }
