// @vitest-environment node
// Rehearses scripts/enrollment-rotation/enrollment-row.mjs in its own disposable database with every migration applied.
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request as httpsRequest } from 'node:https'
import { connect, createServer as createTcpServer } from 'node:net'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { compileFunction, constants as vmConstants } from 'node:vm'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { runOperation } from '../scripts/enrollment-rotation/enrollment-row.mjs'
import { createObservedStateMtlsFetch } from './adapters/mtlsFetch.mjs'
import { createEnrollmentHttp } from './enrollment/http.mjs'
import { createOutboundReceiver } from './enrollment/outbound.mjs'
import { ENROLLMENT_PATH, OUTBOUND_OBSERVATION_PATH } from './enrollment/settings.mjs'
import { createEnrollmentStore } from './enrollment/store.mjs'
import { issueTestCertificate } from './test-fixtures/certificates.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip
const tool = fileURLToPath(new URL('../scripts/enrollment-rotation/enrollment-row.mjs', import.meta.url))
const DAY = 86_400_000
const stamp = ms => new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '')

const scope = { environmentId: 'openkubes-management', tenantId: 'platform' }
const uid = 'c3b45aab-0000-4000-8000-000000000001'
const outboundUid = 'c3b45aab-0000-4000-8000-000000000002'
const secrets = ['session-secret-marker', 'grant-digest-marker', 'subject-marker']

// Load a single edited guard in isolation. The original files and the runtime receiver stay untouched.
const toolUrl = pathToFileURL(tool)
const outboundUrl = new URL('./enrollment/outbound.mjs', import.meta.url)
const nativeImport = compileFunction('return import(specifier)', ['specifier'], {
  importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
})
const pgUrl = pathToFileURL(createRequire(import.meta.url).resolve('pg')).href
const sourceModule = (url, edit, outbound) => {
  let source = readFileSync(url, 'utf8')
  if (edit) {
    const [original, replacement] = edit
    expect(source.split(original)).toHaveLength(2)
    source = source.replace(original, replacement)
  }
  source = source.replace(/( from )'([^']+)'/g, (line, prefix, specifier) => {
    if (specifier === 'pg') return `${prefix}${JSON.stringify(pgUrl)}`
    if (outbound && specifier.endsWith('/enrollment/outbound.mjs')) return `${prefix}${JSON.stringify(outbound)}`
    return specifier.startsWith('.') ? `${prefix}${JSON.stringify(new URL(specifier, url).href)}` : line
  })
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
}

const invalidRepinGuards = {
  'Pull row': ["if (row.connection_method !== method)", "if (false)"],
  pending: ["if (phaseOf(row) !== 'activated')", "if (false)"],
  revoked: ["if (phaseOf(row) !== 'activated')", "if (false)"],
  'wrong UID': ["if (row.cluster_uid !== args.uid)", "if (false)"],
  'wrong intent': ["if (row.intent_id !== args.intent)", "if (false)"],
  'wrong name': ["if (effectiveName(row) !== args['cluster-name']) refuse('The row has a different effective cluster name.')\n  const stored",
    "if (false) refuse('The row has a different effective cluster name.')\n  const stored"],
  'missing row': ["if (!rows.length) refuse('No enrollment row exists for this scope and route.')", "if (false) refuse('No enrollment row exists for this scope and route.')"],
  'null peer': ["if (row.peer_fingerprint !== from.fingerprint256)", "if (false)"],
  'missing observation': ["if (method === 'Outbound' && row.outbound_observed_at === null)", "if (false)"],
  'future observation': ["if (check.future)", "if (false)"],
  'foreign enrollment fingerprint': ["if (check.occupied)", "if (false)"],
  'stored leaf differs': ["if (stored.length !== 1 || !stored[0].raw.equals(from.raw))", "if (stored.length !== 1)"],
  'stored bundle': ["if (stored.length !== 1 || !stored[0].raw.equals(from.raw))", "if (!stored[0]?.raw.equals(from.raw))"],
  'peer differs': ["if (row.peer_fingerprint !== from.fingerprint256)", "if (false)"],
  'two from certificates': ["if (found.length !== 1) refuse(`${label} must contain exactly one certificate.`)\n  return found[0]",
    "if (false) refuse(`${label} must contain exactly one certificate.`)\n  return found[0]"],
  'two to certificates': ["if (found.length !== 1) refuse(`${label} must contain exactly one certificate.`)\n  return found[0]",
    "if (false) refuse(`${label} must contain exactly one certificate.`)\n  return found[0]"],
  CA: ['!certificate.ca &&', '', true],
  'invalid self-signature': ['certificate.verify(certificate.publicKey) &&', '', true],
  'not yet valid': ['Date.parse(certificate.validFrom) <= Date.now() &&', '', true],
  'expired new leaf': ['Date.parse(certificate.validTo) > Date.now()', 'true', true],
  'more than 31 days': ['Date.parse(certificate.validTo) <= Date.now() + 31 * 86400_000', 'true', true],
  'serverAuth leaf': ["if (to.keyUsage?.length !== 1 || to.keyUsage[0] !== CLIENT_AUTH)", "if (false)"],
  'mixed usages': ["if (to.keyUsage?.length !== 1 || to.keyUsage[0] !== CLIENT_AUTH)", "if (false)"],
  'identical leaves': ["if (from.raw.equals(to.raw))", "if (false)"],
}

suite('remote leaf rotation on a disposable PostgreSQL database', { timeout: 30_000 }, () => {
  const database = `enrollment_rotation_${randomBytes(6).toString('hex')}`
  let admin, pool, client, store, root, captures

  const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' })
  const issue = (name, { subject = name, eku = 'serverAuth', san = 'DNS:localhost', ca = false, issuer = name, start = Date.now() - DAY,
    end = Date.now() + 20 * DAY, key } = {}) => {
    openssl('req', '-new', ...(key ? ['-key', `${key}.key`] : ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${name}.key`]),
      '-out', `${name}.csr`, '-subj', `/CN=${subject}`)
    issueTestCertificate({ root, name, issuer, selfSigned: issuer === name, startDate: stamp(start), endDate: stamp(end),
      extensions: `basicConstraints=critical,CA:${ca ? 'TRUE' : 'FALSE'}\n${eku ? `extendedKeyUsage=${eku}\n` : ''}${san ? `subjectAltName=${san}\n` : ''}` })
  }
  const file = name => join(root, name)
  const pem = name => new X509Certificate(readFileSync(file(`${name}.crt`))).toString()
  const fp = name => new X509Certificate(readFileSync(file(`${name}.crt`))).fingerprint256

  const table = async () => (await pool.query(`SELECT to_jsonb(e) AS row FROM ok_console.cluster_enrollments e
    ORDER BY environment_id, tenant_id, route_id`)).rows.map(item => item.row)
  const audits = async () => (await pool.query('SELECT to_jsonb(a) AS row FROM ok_console.cluster_deregistration_audit a ORDER BY intent_id'))
    .rows.map(item => item.row)
  const rowOf = async route => (await table()).find(row => row.route_id === route && row.tenant_id === scope.tenantId)
  const others = (rows, route) => rows.filter(row => row.route_id !== route || row.tenant_id !== scope.tenantId)
  const without = (row, ...names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)))
  const flags = values => Object.entries(values).flatMap(([name, value]) => [`--${name}`, value])
  const run = (operation, values, connection = client) => runOperation(connection, [operation, ...flags(values)])
  const refused = async (operation, values, message, connection) => {
    const before = [await table(), await audits()]
    await expect(run(operation, values, connection)).rejects.toThrow(message)
    expect([await table(), await audits()]).toEqual(before)
  }

  const pull = async (routeId, clusterUid, certificate, { tenantId = scope.tenantId, activate = true } = {}) => {
    const { intent_id: intent } = await store.begin({ routeId, subjectId: 'operator', method: 'OIDC', revision: 'rev', ...scope, tenantId })
    expect(await store.bind(intent, clusterUid, certificate)).toBe(true)
    if (activate) expect(await store.activate(intent)).toBe(true)
    return intent
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${database}`)
    const url = new URL(connectionString)
    url.pathname = `/${database}`
    pool = new pg.Pool({ connectionString: url.href, max: 6 })
    client = await pool.connect()
    const directory = new URL('./security/postgres/', import.meta.url)
    const migrations = readdirSync(directory).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()
    expect(migrations).toContain('007_enrollment_authentication_method.sql')
    for (const name of migrations) await client.query(readFileSync(new URL(name, directory), 'utf8'))
    store = createEnrollmentStore(pool)

    root = mkdtempSync(join(tmpdir(), 'enrollment-rotation-'))
    issue('old')
    issue('new')
    issue('foreign')
    issue('client-ca', { ca: true, eku: '', san: '' })
    issue('console-client', { issuer: 'client-ca', eku: 'clientAuth', san: '' })
    issue('expired', { start: Date.now() - 20 * DAY, end: Date.now() - DAY })
    issue('future', { start: Date.now() + DAY })
    issue('same-subject', { subject: 'old' })
    issue('other-san', { san: 'DNS:other.example.test' })
    issue('extra-san', { san: 'DNS:localhost,DNS:other.example.test' })
    issue('ca-leaf', { ca: true })
    issue('issued', { issuer: 'client-ca' })
    issue('same-name', { issuer: 'client-ca', subject: 'client-ca' })
    issue('same-key', { issuer: 'client-ca', key: 'client-ca' })
    issue('client-usage', { eku: 'clientAuth' })
    issue('both-usages', { eku: 'serverAuth,clientAuth' })
    issue('long-lived', { end: Date.now() + 40 * DAY })
    issue('old-peer', { eku: 'clientAuth', san: '' })
    issue('new-peer', { eku: 'clientAuth', san: '' })
    issue('third-peer', { eku: 'clientAuth', san: '' })
    issue('expired-peer', { eku: 'clientAuth', san: '', start: Date.now() - 20 * DAY, end: Date.now() - DAY })
    issue('future-peer', { eku: 'clientAuth', start: Date.now() + DAY })
    issue('long-peer', { eku: 'clientAuth', end: Date.now() + 32 * DAY })
    issue('ca-peer', { eku: 'clientAuth', ca: true })
    issue('wrong-signature', { eku: 'clientAuth', issuer: 'client-ca', subject: 'client-ca' })
    issue('different-issuer', { eku: 'clientAuth', issuer: 'client-ca', key: 'client-ca' })
    writeFileSync(file('old-peer-pair.crt'), pem('old-peer') + pem('third-peer'))
    writeFileSync(file('new-peer-pair.crt'), pem('new-peer') + pem('third-peer'))
    writeFileSync(file('malformed.crt'), '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n')
    writeFileSync(file('noise.crt'), `${pem('new')}trailing text\n`)
    writeFileSync(file('blank.crt'), '\n')
    writeFileSync(file('empty.crt'), '')
    writeFileSync(file('large.crt'), pem('new') + ' '.repeat(4 * 1024 * 1024))
    mkdirSync(file('directory.crt'))
    execFileSync('mkfifo', [file('fifo.crt')])
    writeFileSync(file('pair.crt'), pem('new') + pem('foreign'))
  }, 60_000)

  afterAll(async () => {
    client?.release()
    await pool?.end()
    await admin?.query(`DROP DATABASE IF EXISTS ${database}`)
    await admin?.end()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE ok_console.cluster_enrollments, ok_console.cluster_deregistration_audit')
    captures = mkdtempSync(join(root, 'capture-'))
    // Rows that no operation may touch: another route, and the same route in another tenant.
    await pull('other', randomUUID(), pem('foreign'))
    await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision, environment_id, tenant_id, expires_at)
      VALUES ('target', $1, 'operator', 'rev', $2, 'other-tenant', clock_timestamp())`, [randomUUID(), scope.environmentId])
  })

  describe('Pull pin rollover', () => {
    let intent, args
    beforeEach(async () => {
      intent = await pull('target', uid, pem('old'))
      args = { environment: scope.environmentId, tenant: scope.tenantId, route: 'target', uid, intent, hostname: 'localhost',
        'old-cert': file('old.crt'), 'new-cert': file('new.crt') }
    })
    const setPin = value => pool.query('UPDATE ok_console.cluster_enrollments SET server_certificate=$1 WHERE intent_id=$2', [value, intent])

    it('moves old, overlap, new, overlap, old while every other column and row stays the same', async () => {
      const original = await table()
      const step = async (operation, extra, before, after) => {
        await expect(run(operation, { ...args, ...extra })).resolves.toEqual({ operation, route: 'target', changed: 1, intent,
          before: before.map(fp), after: after.map(fp) })
        const rows = await table()
        expect(others(rows, 'target')).toEqual(others(original, 'target'))
        const row = await rowOf('target')
        expect(without(row, 'server_certificate')).toEqual(without(original.find(item => item.intent_id === intent), 'server_certificate'))
        expect(row.server_certificate).toBe(after.map(pem).join(''))
      }
      await step('pin-overlap', { from: 'old' }, ['old'], ['old', 'new'])
      await step('pin-new-only', {}, ['old', 'new'], ['new'])
      await step('pin-overlap', { from: 'new' }, ['new'], ['old', 'new'])
      await step('pin-old-only', {}, ['old', 'new'], ['old'])
      expect(await table()).toEqual(original)
      expect(await audits()).toEqual([])
    })

    it('stores values that the Console transport accepts and refuses as intended', async () => {
      const servers = {}
      for (const name of ['old', 'new', 'foreign']) {
        servers[name] = createServer({ key: readFileSync(file(`${name}.key`)), cert: pem(name), ca: pem('client-ca'), requestCert: true,
          rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (_, response) => response.end(name))
        await new Promise(done => servers[name].listen(0, '127.0.0.1', done))
      }
      const served = async (name) => {
        const fetch = createObservedStateMtlsFetch({ ca: (await rowOf('target')).server_certificate, certificate: pem('console-client'),
          privateKey: readFileSync(file('console-client.key')) })
        return fetch(`https://localhost:${servers[name].address().port}/`).then(response => response.text(), error => error.code)
      }
      const outcomes = async () => [await served('old'), await served('new'), await served('foreign')]
      const denied = 'DEPTH_ZERO_SELF_SIGNED_CERT'
      try {
        expect(await outcomes()).toEqual(['old', denied, denied])
        await run('pin-overlap', { ...args, from: 'old' })
        expect(await outcomes()).toEqual(['old', 'new', denied])
        await run('pin-new-only', args)
        expect(await outcomes()).toEqual([denied, 'new', denied])
        await run('pin-overlap', { ...args, from: 'new' })
        expect(await outcomes()).toEqual(['old', 'new', denied])
        await run('pin-old-only', args)
        expect(await outcomes()).toEqual(['old', denied, denied])
      } finally {
        for (const server of Object.values(servers)) { server.closeAllConnections(); await new Promise(done => server.close(done)) }
      }
    })

    it.each([
      ['an absent row', { route: 'absent' }, /No enrollment row/],
      ['another environment', { environment: 'other' }, /No enrollment row/],
      ['another tenant', { tenant: 'other-tenant' }, /not active/],
      ['another UID', { uid: outboundUid }, /different cluster UID/],
      ['another intent', { intent: randomUUID() }, /different intent/],
      ['the wrong starting pin', { from: 'new' }, /current pin is not exactly/],
      ['a different old leaf', { 'old-cert': 'foreign.crt' }, /current pin is not exactly/],
      ['an expired new leaf', { 'new-cert': 'expired.crt' }, /expired or not yet valid/],
      ['a not-yet-valid new leaf', { 'new-cert': 'future.crt' }, /expired or not yet valid/],
      ['malformed PEM', { 'new-cert': 'malformed.crt' }, /malformed certificate/],
      ['text around the PEM', { 'new-cert': 'noise.crt' }, /not plain certificate PEM/],
      ['a private key file', { 'new-cert': 'new.key' }, /not plain certificate PEM/],
      ['a file with two certificates', { 'new-cert': 'pair.crt' }, /exactly one certificate/],
      ['the same subject as the old leaf', { 'new-cert': 'same-subject.crt' }, /distinct subjects/],
      ['a different SAN', { 'new-cert': 'other-san.crt' }, /exactly the expected DNS name/],
      ['an extra SAN', { 'new-cert': 'extra-san.crt' }, /exactly the expected DNS name/],
      ['a CA certificate', { 'new-cert': 'ca-leaf.crt' }, /is a CA certificate/],
      ['a CA-issued leaf', { 'new-cert': 'issued.crt' }, /not self-signed/],
      ['a leaf signed by another key under its own name', { 'new-cert': 'same-name.crt' }, /not self-signed/],
      ['a leaf signed by its own key under another name', { 'new-cert': 'same-key.crt' }, /not self-signed/],
      ['a blank file', { 'new-cert': 'blank.crt' }, /not plain certificate PEM/],
      ['an empty file', { 'new-cert': 'empty.crt' }, /empty, too large or not a regular file/],
      ['an oversized file', { 'new-cert': 'large.crt' }, /empty, too large or not a regular file/],
      ['a directory', { 'new-cert': 'directory.crt' }, /empty, too large or not a regular file/],
      ['a named pipe', { 'new-cert': 'fifo.crt' }, /empty, too large or not a regular file/],
      ['a clientAuth leaf', { 'new-cert': 'client-usage.crt' }, /exactly the serverAuth/],
      ['a leaf with a second usage', { 'new-cert': 'both-usages.crt' }, /exactly the serverAuth/],
      ['more than 31 days of validity', { 'new-cert': 'long-lived.crt' }, /more than 31 days/],
    ])('refuses %s', async (_, change, message) => {
      const paths = Object.fromEntries(Object.entries(change).map(([name, value]) => [name, name.endsWith('-cert') ? file(value) : value]))
      await refused('pin-overlap', { ...args, from: 'old', ...paths }, message)
    })

    it('refuses a stale second run of every step', async () => {
      await run('pin-overlap', { ...args, from: 'old' })
      await refused('pin-overlap', { ...args, from: 'old' }, /current pin is not exactly/)
      await run('pin-new-only', args)
      await refused('pin-new-only', args, /current pin is not exactly/)
      await refused('pin-old-only', args, /current pin is not exactly/)
    })

    it('refuses a foreign second pin and more than two stored certificates', async () => {
      for (const stored of [pem('old') + pem('foreign'), pem('old') + pem('new') + pem('foreign'), pem('new') + pem('old')]) {
        await setPin(stored)
        await refused('pin-new-only', args, /current pin is not exactly/)
      }
      await setPin('not a certificate')
      await refused('pin-new-only', args, /stored certificate is not plain/)
    })

    it('narrows to new when the old leaf has expired, but never returns to an expired old leaf', async () => {
      const expired = { ...args, 'old-cert': file('expired.crt') }
      await setPin(pem('expired'))
      await run('pin-overlap', { ...expired, from: 'old' })
      await refused('pin-old-only', expired, /expired or not yet valid/)
      await run('pin-new-only', expired)
      await refused('pin-overlap', { ...expired, from: 'new' }, /expired or not yet valid/)
    })

    it('refuses pending, bound, revoked and Outbound rows', async () => {
      const values = { ...args, from: 'old' }
      await pool.query('UPDATE ok_console.cluster_enrollments SET activated_at=NULL WHERE intent_id=$1', [intent])
      await refused('pin-overlap', values, /not active/)
      await store.activate(intent)
      await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method='Outbound' WHERE intent_id=$1`, [intent])
      await refused('pin-overlap', values, /not a Pull enrollment/)
      await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method='Pull' WHERE intent_id=$1`, [intent])
      expect(await store.revoke({ routeId: 'target', ...scope, subjectId: 'operator' })).toBe(true)
      await refused('pin-overlap', values, /not active/)
    })

    it('refuses when another session holds or has just changed the row', async () => {
      const other = await pool.connect()
      try {
        await other.query('BEGIN')
        await other.query('SELECT 1 FROM ok_console.cluster_enrollments WHERE intent_id=$1 FOR UPDATE', [intent])
        await refused('pin-overlap', { ...args, from: 'old' }, /Another session holds the row/)
        await other.query('UPDATE ok_console.cluster_enrollments SET server_certificate=$1 WHERE intent_id=$2', [pem('foreign'), intent])
        const waiting = run('pin-overlap', { ...args, from: 'old' }).catch(error => error)
        await expect.poll(async () => (await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname=$1 AND wait_event_type='Lock'`, [database])).rows[0].count, { timeout: 10_000 }).toBe(1)
        await other.query('COMMIT')
        expect((await waiting).message).toMatch(/current pin is not exactly/)
        expect((await rowOf('target')).server_certificate).toBe(pem('foreign'))
      } finally { await other.query('ROLLBACK'); other.release() }
    })

    it('rolls back when the update does not change exactly one row', async () => {
      await pool.query(`CREATE FUNCTION skip_update() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
        CREATE TRIGGER skip_update BEFORE UPDATE ON ok_console.cluster_enrollments FOR EACH ROW EXECUTE FUNCTION skip_update()`)
      try { await refused('pin-overlap', { ...args, from: 'old' }, /exactly one row, not 0/) } finally {
        await pool.query('DROP TRIGGER skip_update ON ok_console.cluster_enrollments; DROP FUNCTION skip_update()')
      }
    })

    it('refuses a table with unreviewed columns', async () => {
      await pool.query('ALTER TABLE ok_console.cluster_enrollments ADD COLUMN later text')
      try { await refused('pin-overlap', { ...args, from: 'old' }, /reviewed columns/) } finally {
        await pool.query('ALTER TABLE ok_console.cluster_enrollments DROP COLUMN later')
      }
    })

    it('reports an unconfirmed commit as unknown instead of unchanged', async () => {
      const lossy = { query: async (text, values) => {
        const result = await client.query(text, values)
        if (text === 'COMMIT') throw new Error('connection lost')
        return result
      } }
      const error = await run('pin-overlap', { ...args, from: 'old' }, lossy).catch(failure => failure)
      expect(error.message).toMatch(/not confirmed\. Run inspect/)
      expect(error.message).not.toMatch(/The database was not changed/)
      await expect(run('inspect', { environment: args.environment, tenant: args.tenant, route: 'target' }))
        .resolves.toMatchObject({ phase: 'activated', intent, pins: [fp('old'), fp('new')], serverVersion: expect.stringMatching(/^\d+/) })
    })

    it.each([[[]], [['unknown']], [['pin-new-only']], [['inspect', '--environment', 'a', '--tenant', 'b']],
      [['capture', ...flags({ environment: 'a', tenant: 'b', route: 'c', method: 'Push', 'cluster-name': 'd', uid, intent: uid, fingerprint: Array(32).fill('AA').join(':'), out: 'e' })]],
      [['inspect', '--environment', 'a', '--tenant', 'b', '--route', 'c', '--extra', 'd']]])(
      'refuses the command line %j before any query', async (argv) => {
        await expect(runOperation({ query: () => { throw new Error('queried') } }, argv)).rejects.toThrow(/Expected one operation|missing or malformed|accepts only/)
      })
  })

  describe('capture and Outbound restore', () => {
    const clusterName = 'ok-shared'
    const envelope = JSON.parse(readFileSync(new URL('./openKubesObservedState.fixtures.json', import.meta.url), 'utf8')).snapshots['hosting-cluster']
    let receiver, oldIntent, baseline, capturePath, captureHash

    // Observation times advance on their own, slightly in the past, so a wall-clock correction cannot reorder them.
    let observation = Date.now() - 100_000
    const nextObservation = () => new Date(observation += 1000).toISOString()

    // A real mTLS connection to the Console's receiver, presenting the named peer.
    const submit = async (name, now = nextObservation()) => {
      const payload = structuredClone(envelope)
      payload.metadata.observedAt = now
      for (const item of payload.data.evidence) item.observedAt = now
      payload.data.clusters.find(cluster => cluster.name === clusterName).profile = 'Kubernetes observation'
      payload.data.clusterIdentity = { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: outboundUid }
      const body = JSON.stringify(payload)
      return new Promise((done, fail) => {
        const request = httpsRequest({ host: '127.0.0.1', port: receiver.address().port, path: OUTBOUND_OBSERVATION_PATH, method: 'POST', agent: false,
          servername: 'localhost', ca: pem('old'), cert: pem(name), key: readFileSync(file(`${name}.key`)),
          headers: { 'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"', 'Content-Length': Buffer.byteLength(body) },
        }, (response) => { response.resume(); done(response.statusCode) })
        request.on('error', fail)
        request.end(body)
      })
    }
    const begin = async (extra = {}) => (await store.beginOutbound({ routeId: clusterName, subjectId: 'subject-marker', method: 'OIDC', revision: 'rev',
      ...scope, sessionId: 'session-secret-marker', ...extra })).intent_id
    const grant = async (intent, peer, clusterUid = outboundUid) => {
      const digest = randomBytes(32).toString('base64url')
      expect(await store.issueTerminalGrant({ intent, subjectId: 'subject-marker', method: 'OIDC', revision: 'rev', ...scope, digest, challenge: 'challenge',
        clusterUid, peer: fp(peer), sessionId: 'session-secret-marker' })).toBe(true)
      expect(await store.bindTerminalGrant({ intent, clusterUid, certificate: pem(peer), peer: fp(peer), digest, challenge: 'challenge' })).toBe(true)
    }
    const registrationStatus = async () => {
      const outbound = { ...scope, url: new URL('https://receiver.example.test'), namespace: 'observations' }
      const context = { subject: { method: 'Local', subjectId: 'operator' }, scope: { environmentId: scope.environmentId, tenantIds: [scope.tenantId] } }
      const http = createEnrollmentHttp({ settings: { routes: new Map(), outbound, chart: {} }, store, localAuth: true, installer: '',
        authorize: async () => ({ decision: { allowed: true }, context }), readCatalogue: async () => ({ clusters: [] }) })
      let sent
      await http({ request: { method: 'GET', headers: {} }, response: {}, pathname: ENROLLMENT_PATH, send: (...answer) => { sent = answer } })
      return sent
    }
    const deregister = intent => store.revoke({ routeId: clusterName, ...scope, subjectId: 'revoker', intent }, true)
    const identity = () => ({ environment: scope.environmentId, tenant: scope.tenantId, route: baseline.route_id, 'cluster-name': clusterName,
      uid: outboundUid, intent: oldIntent, fingerprint: fp('old-peer') })
    const restoreArgs = (phase, intent, currentUid, peer) => ({ ...identity(), capture: capturePath, 'capture-sha256': captureHash, phase,
      'current-intent': intent, 'current-uid': currentUid ?? 'none', 'current-peer': peer ? fp(peer) : 'none', operator: 'rotation-operator' })
    const captureRow = async () => {
      const result = await run('capture', { ...identity(), method: 'Outbound', out: capturePath })
      captureHash = result.captureSha256
      return result
    }

    beforeAll(async () => {
      receiver = createServer({ key: readFileSync(file('old.key')), cert: pem('old'), requestCert: true, rejectUnauthorized: false },
        createOutboundReceiver({ store, settings: { ...scope, namespace: 'observations' } }))
      await new Promise(done => receiver.listen(0, '127.0.0.1', done))
    })
    afterAll(async () => { receiver?.closeAllConnections(); await new Promise(done => receiver ? receiver.close(done) : done()) })
    beforeEach(async () => {
      oldIntent = await begin()
      await grant(oldIntent, 'old-peer')
      expect(await submit('old-peer')).toBe(204)
      baseline = await rowOf(clusterName)
      capturePath = join(captures, 'row.json')
      await captureRow()
    })

    describe('in-place Outbound repin using the runtime login', () => {
      const role = `rotation_runtime_${randomBytes(6).toString('hex')}`
      let runtime, runtimeUrl
      const args = (from = 'old-peer', to = 'new-peer', direction = 'forward') => ({
        environment: scope.environmentId, tenant: scope.tenantId, route: clusterName, 'cluster-name': clusterName,
        uid: outboundUid, intent: oldIntent, operator: 'operator@example.test', change: 'CHANGE-123', direction,
        'from-cert': file(`${from}.crt`), 'to-cert': file(`${to}.crt`),
      })
      const plan = input => run('repin-plan', input, runtime)
      const apply = (input, operationId) => run('outbound-repin', { ...input, 'operation-id': operationId }, runtime)
      const update = (expression, ...values) => pool.query(`UPDATE ok_console.cluster_enrollments SET ${expression}
        WHERE intent_id=$1`, [oldIntent, ...values])
      const json = async () => (await pool.query(`SELECT (to_jsonb(e) - 'server_certificate' - 'peer_fingerprint')::text AS unchanged
        FROM ok_console.cluster_enrollments e WHERE intent_id=$1`, [oldIntent])).rows[0].unchanged

      const mutation = async edit => {
        const outbound = edit[2] ? sourceModule(outboundUrl, edit) : undefined
        return (await nativeImport(sourceModule(toolUrl, outbound ? null : edit, outbound))).runOperation
      }
      const killed = (label, edit) => {
        const file = edit[2] ? outboundUrl : toolUrl
        const line = readFileSync(file, 'utf8').split(edit[0])[0].split('\n').length
        console.log(`Mutation killed: ${file.pathname.split('/').at(-1)}:${line} — ${label}`)
      }
      const revision = async () => (await pool.query('SELECT xmin::text AS xmin FROM ok_console.cluster_enrollments WHERE intent_id=$1', [oldIntent])).rows[0]?.xmin
      const kill = async (label, edit, operation, values, diagnostic, { writes = false, connection = runtime, fallback, writeFallback } = {}) => {
        const mutated = await mutation(edit)
        const before = [await table(), await audits(), await revision()]
        const invoke = (op, input) => mutated(connection, [op, ...flags(input)]).then(value => ({ value }), error => ({ error }))
        let result = await invoke(operation, values)
        expect(result.error?.message ?? '').not.toMatch(diagnostic)
        if (operation === 'repin-plan' && !fallback) {
          expect(result.value).toMatchObject({ operation: 'repin-plan' })
          result = await invoke('outbound-repin', { ...values, 'operation-id': result.value.operationId })
          writes = !writeFallback
        }
        if (writes) {
          expect(result.value, result.error?.message).toMatchObject({ changed: 1 })
          const intended = new X509Certificate(readFileSync(values['to-cert']))
          expect(await rowOf(clusterName)).toMatchObject({ peer_fingerprint: intended.fingerprint256, server_certificate: intended.toString() })
          expect(await revision()).not.toBe(before[2])
        } else {
          expect(result.error?.message).toMatch(fallback ?? writeFallback)
          expect([await table(), await audits(), await revision()]).toEqual(before)
        }
        killed(`${label} (${writes ? 'wrote' : 'diagnostic only'})`, edit)
      }

      beforeAll(async () => {
        const password = randomBytes(24).toString('hex')
        await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'; GRANT USAGE ON SCHEMA ok_console TO ${role};
          GRANT SELECT, UPDATE ON ok_console.cluster_enrollments TO ${role};
          GRANT INSERT ON ok_console.cluster_deregistration_audit TO ${role}`)
        const url = new URL(pool.options.connectionString)
        url.username = role
        url.password = password
        runtimeUrl = url.href
        runtime = new pg.Client({ connectionString: runtimeUrl })
        await runtime.connect()
      })
      afterAll(async () => {
        await runtime?.end()
        await pool.query(`DROP OWNED BY ${role}; DROP ROLE IF EXISTS ${role}`)
      })

      it('preserves every other column and reverses which leaf the receiver accepts', async () => {
        const { rows: [grants] } = await runtime.query(`SELECT current_user AS login,
          has_table_privilege('ok_console.cluster_enrollments','SELECT') AS read,
          has_table_privilege('ok_console.cluster_enrollments','UPDATE') AS pin,
          has_table_privilege('ok_console.cluster_enrollments','INSERT,DELETE') AS other,
          has_table_privilege('ok_console.cluster_deregistration_audit','INSERT') AS append,
          has_table_privilege('ok_console.cluster_deregistration_audit','SELECT') AS audit_read`)
        expect(grants).toEqual({ login: role, read: true, pin: true, other: false, append: true, audit_read: false })
        await update('inventory_retired=true, outbound_cluster_name=NULL')
        const scopeArgs = { environment: scope.environmentId, tenant: scope.tenantId, route: clusterName }
        await expect(run('inspect', scopeArgs, runtime)).resolves.toMatchObject({ intent: oldIntent, peer: fp('old-peer') })
        const otherRows = others(await table(), clusterName)
        for (const [from, to, direction] of [['old-peer', 'new-peer', 'forward'], ['new-peer', 'old-peer', 'rollback']]) {
          const input = args(from, to, direction)
          const before = await rowOf(clusterName)
          const unchanged = await json()
          const planned = await plan(input)
          expect(await rowOf(clusterName)).toEqual(before)
          const leaf = name => ({ fingerprint: fp(name), expiresAt: new X509Certificate(pem(name)).validToDate.toISOString() })
          expect(planned).toMatchObject({ environment: scope.environmentId, tenant: scope.tenantId, route: clusterName,
            clusterName, uid: outboundUid, intent: oldIntent, direction, from: leaf(from), to: leaf(to),
            operator: input.operator, change: input.change, observedAt: before.outbound_observed_at,
            operationId: expect.stringMatching(/^\d{13}\.[a-f0-9]{64}$/), databaseTime: expect.any(String) })
          const changed = await apply(input, planned.operationId)
          expect(changed).toMatchObject({ ...without(planned, 'operation', 'databaseTime'), operation: 'outbound-repin', changed: 1 })
          expect(await json()).toBe(unchanged)
          expect(await rowOf(clusterName)).toMatchObject({ peer_fingerprint: fp(to), server_certificate: pem(to) })
          expect(await submit(from)).toBe(403)
          expect(await submit(to)).toBe(204)
          const latest = await rowOf(clusterName)
          expect(latest.intent_id).toBe(oldIntent)
          expect(latest.peer_fingerprint).toBe(fp(to))
          expect(Date.parse(latest.outbound_observed_at)).toBeGreaterThan(Date.parse(changed.observedAt))
        }
        expect(others(await table(), clusterName)).toEqual(otherRows)
        expect(await audits()).toEqual([])
      })

      it.each([
        ['Pull row', () => update("connection_method='Pull'"), /not an Outbound/],
        ['pending', () => update('activated_at=NULL'), /not active/],
        ['revoked', () => update('revoked_at=clock_timestamp()'), /not active/],
        ['wrong UID', () => ({ uid }), /different cluster UID/],
        ['wrong intent', () => ({ intent: uid }), /different intent/],
        ['wrong name', () => ({ 'cluster-name': 'foreign' }), /different effective cluster name/],
        ['missing row', () => ({ route: 'absent' }), /No enrollment row/],
        ['null peer', () => update('peer_fingerprint=NULL'), /different peer fingerprint/],
        ['missing observation', () => update('outbound_observed_at=NULL'), /no accepted observation/],
        ['future observation', () => update("outbound_observed_at=clock_timestamp()+interval '1 minute'"), /observation is in the future/],
        ['foreign enrollment fingerprint', () => pool.query("UPDATE ok_console.cluster_enrollments SET peer_fingerprint=$1 WHERE route_id='other'", [fp('new-peer')]), /Another active enrollment/],
        ['stored leaf differs', () => update('server_certificate=$2', pem('third-peer')), /stored leaf/],
        ['stored bundle', () => update('server_certificate=$2', pem('old-peer') + pem('third-peer')), /stored leaf/],
        ['peer differs', () => update('peer_fingerprint=$2', fp('third-peer')), /different peer fingerprint/],
        ['two from certificates', () => ({ 'from-cert': file('old-peer-pair.crt') }), /from file must contain exactly one/],
        ['two to certificates', () => ({ 'to-cert': file('new-peer-pair.crt') }), /to file must contain exactly one/],
        ...[['CA', 'ca-peer'], ['invalid self-signature', 'wrong-signature'], ['not yet valid', 'future-peer'],
          ['expired new leaf', 'expired-peer'], ['more than 31 days', 'long-peer']]
          .map(([label, name]) => [label, () => ({ 'to-cert': file(`${name}.crt`) }), /not a valid self-signed Outbound leaf/]),
        ...[['serverAuth leaf', 'new'], ['mixed usages', 'both-usages']]
          .map(([label, name]) => [label, () => ({ 'to-cert': file(`${name}.crt`) }), /exactly the clientAuth/]),
        ['identical leaves', () => ({ 'to-cert': file('old-peer.crt') }), /identical/],
      ])('rejects %s at planning and apply', async (label, setup, message) => {
        const original = await plan(args())
        const value = await setup()
        const input = { ...args(), ...(value?.command ? {} : value) }
        await refused('repin-plan', input, message, runtime)
        await refused('outbound-repin', { ...input, 'operation-id': original.operationId }, message, runtime)
        const fallback = { 'missing row': /unexpected error/, 'serverAuth leaf': /not a valid self-signed Outbound leaf/ }[label]
        const writeFallback = { 'foreign enrollment fingerprint': /Another active enrollment/, 'wrong intent': /change exactly one row, not 0/ }[label]
        await kill(label, invalidRepinGuards[label], 'repin-plan', input, message, { fallback, writeFallback })
      })

      it('lists and terminates only the selected own non-idle session using the runbook SQL', async () => {
        const doc = readFileSync(new URL('../docs/operations/outbound-producer-rotation.md', import.meta.url), 'utf8')
        const [list, stop] = [...doc.matchAll(/^```sql\n([\s\S]+?)^```$/gm)].map(match => match[1])
        expect(list).toContain('FROM pg_stat_activity')
        expect(stop).toContain('pg_terminate_backend')
        const terminate = stop.replace(":'target_pid'", '$1').replace(":'target_start'", '$2')
        const idle = new pg.Client({ connectionString: runtimeUrl, application_name: 'enrollment-row' })
        const writer = new pg.Client({ connectionString: runtimeUrl, application_name: 'enrollment-row' })
        const foreign = new pg.Client({ connectionString: pool.options.connectionString, application_name: 'enrollment-row' })
        writer.on('error', () => {}) // Expected when our own backend is terminated by the tested statement.
        onTestFinished(() => Promise.all([idle.end(), writer.end(), foreign.end()]))
        await Promise.all([idle.connect(), writer.connect(), foreign.connect()])
        await Promise.all([writer.query('BEGIN'), foreign.query('BEGIN')])
        const backendStart = async pid => (await pool.query('SELECT backend_start::text AS stamp FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0].stamp
        const stamp = await backendStart(writer.processID)
        expect((await runtime.query(list)).rows).toEqual([expect.objectContaining({ pid: writer.processID, backend_start: stamp, state: 'idle in transaction' })])
        for (const [pid, start] of [[idle.processID, await backendStart(idle.processID)], [foreign.processID, await backendStart(foreign.processID)],
          [writer.processID, '1970-01-01T00:00:00Z']]) expect((await runtime.query(terminate, [pid, start])).rows).toEqual([])
        expect((await runtime.query(terminate, [writer.processID, stamp])).rows).toEqual([{ terminated: true }])
        await vi.waitFor(async () => expect((await runtime.query(list)).rows).toEqual([]))
        expect((await idle.query('SELECT 1 AS live')).rows).toEqual([{ live: 1 }])
        expect((await foreign.query('SELECT 1 AS live')).rows).toEqual([{ live: 1 }])
      })

      it.each(['normal', 'lost commits', 'late commit', 'killed Helm', 'killed helper', 'baseline drift with idle session', 'window closes before pin'])(
        'runs the shipped shell workflow against PostgreSQL 16 (%s)', async scenario => {
        const dir = mkdtempSync(join(root, 'joined-'))
        const work = join(dir, 'work')
        mkdirSync(work, { mode: 0o700 })
        const put = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value))
        const get = name => JSON.parse(readFileSync(join(dir, name), 'utf8'))
        const chart = join(dir, 'chart.tgz')
        writeFileSync(chart, 'chart fixture')
        const image = `producer@sha256:${'1'.repeat(64)}`
        const release = (revision, status, description, target) => ({ revision, status, description, chart: 'producer-0.9.0', target })
        put('history', [release(5, 'deployed', 'Install complete', 'old')])
        put('mounted', 'old')
        const leafData = data => Buffer.from(data).toString('base64')
        put('secret-old', { metadata: { uid: 'old-secret-uid' }, data: { 'tls.crt': leafData(pem('old-peer')),
          'tls.key': leafData(readFileSync(file('old-peer.key'))), 'client-ca.crt': leafData(pem('client-ca')) } })
        // Only the external orchestrators are fake. All Node invocations, certificates, fs locks, and SQL are real.
        const fake = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const bin = path.basename(process.argv[1]);
const args = process.argv.slice(2).filter(x => !x.startsWith('--request-timeout='));
args.splice(args.indexOf('--kubeconfig'), 2); if (args.includes('-n')) args.splice(args.indexOf('-n'), 2);
const [verb, kind, name] = args; const opt = x => args[args.indexOf(x) + 1];
const record = name => path.join(process.env.FAKE_DIR, name);
const get = name => JSON.parse(fs.readFileSync(record(name), 'utf8'));
const put = (name, value) => fs.writeFileSync(record(name), JSON.stringify(value));
const out = value => process.stdout.write(typeof value === 'string' ? value + '\\n' : JSON.stringify(value) + '\\n');
const deployment = target => ({kind:'Deployment',metadata:{name:'observer',namespace:'observations'},spec:{template:{metadata:{},spec:{
  containers:[{name:'producer',image:${JSON.stringify(image)}}],volumes:[{name:'tls',secret:{secretName:target}}]}}}});
const manifests = target => JSON.stringify(deployment(target));
const mounted = get('mounted'); const history = get('history'); const rev = history.at(-1).revision;
const visible = name => fs.existsSync(record(name));
const ready = [{type:'Ready',status:'True'}];
if (bin === 'kubectl') {
  if (verb === 'get' && kind === 'namespace') out(process.env.EXPECTED_UID);
  else if (verb === 'get' && kind === 'secret') {
    if (name === 'database') out(Buffer.from(process.env.RUNTIME_URL).toString('base64'));
    else if (args.includes('--ignore-not-found')) { if (fs.existsSync(record('secret-' + name))) out('secret/' + name); }
    else { const secret = get('secret-' + name); out(args.some(x => x.includes('metadata.uid')) ? secret.metadata.uid : secret); }
  } else if (verb === 'create' && kind === 'secret') {
    const data = {}; for (const arg of args.filter(x => x.startsWith('--from-file='))) {
      const [, key, file] = arg.split('='); data[key] = fs.readFileSync(file === '/dev/stdin' ? 0 : file).toString('base64');
    } out({metadata:{name:args[3],uid:'new-secret-uid'},data});
  } else if (verb === 'create' && kind === '-f') {
    const secret = JSON.parse(fs.readFileSync(0, 'utf8')); put('secret-' + secret.metadata.name, secret); out('created');
  } else if (verb === 'get' && kind === 'deployment') out(deployment(mounted));
  else if (verb === 'get' && kind === 'pods') out({items:[{metadata:{uid:'pod-' + rev + '-' + mounted},
    spec:deployment(mounted).spec.template.spec,status:{phase:'Running',conditions:ready}},
    ...(visible('evicted') ? [{metadata:{uid:'evicted-pod'},status:{phase:'Failed',reason:'Evicted'}}] : [])]});
  else throw Error(args.join(' '));
} else if (verb === 'history') out(history.map(({target,...item}) => item));
else if (verb === 'show' && kind === 'chart') out({name:'producer',version:'0.9.0'});
else if (verb === 'get' && kind === 'metadata') out({chart:'producer',version:'0.9.0'});
else if (verb === 'get' && kind === 'values') out({image:${JSON.stringify(image)},tls:{existingSecret:mounted}});
else if (verb === 'get' && kind === 'manifest') out(manifests(history.find(item => item.revision === Number(opt('--revision'))).target));
else if (verb === 'upgrade' || verb === 'rollback') {
  const target = verb === 'upgrade' ? opt('--set-string').split('=')[1] : history[0].target;
  if (args.includes('--dry-run=server')) out({manifest:manifests(target)});
  else {
    const fault = visible(verb + '-fault') ? get(verb + '-fault') : '';
    const step = {revision:rev + 1,status:'deployed',chart:'producer-0.9.0',target,
      description:verb === 'upgrade' ? 'Upgrade complete' : 'Rollback to ' + name};
    const finish = () => { history[history.length - 2].status = 'superseded'; put('history', history); };
    history.push(step); put('mounted',target);
    if (fault && verb === 'upgrade') {
      put('history', [...history.slice(0, -1), {...step,status:'pending-upgrade',description:'Preparing upgrade'}]);
      if (fault === 'kill') process.kill(process.pid, 'SIGKILL');
      else {
        put('helm-parent', process.ppid);
        const timer = setInterval(() => { if (visible('finish-upgrade')) { clearInterval(timer); finish(); } }, 40);
        setTimeout(() => { if (!visible('finish-upgrade')) { clearInterval(timer); process.exitCode=1; } }, 12_000).unref();
      }
    } else if (fault === 'timeout') {
      put('history', [...history.slice(0, -1), {...step,status:'failed',description:'Release "observer" failed: context deadline exceeded'}]);
      process.stderr.write('Error: release observer failed: context deadline exceeded\\n'); process.exitCode=1;
    } else finish();
  }
} else throw Error(args.join(' '));
`
        for (const bin of ['kubectl', 'helm']) writeFileSync(join(dir, bin), fake, { mode: 0o700 })

        // A transparent localhost transport shim delivers a late real receiver publication or loses a real COMMIT reply.
        // pg sends BEGIN and COMMIT as simple-query messages on this plaintext socket.
        const db = new URL(runtimeUrl)
        const sockets = new Set()
        let fault = '', landed = 0, releaseCommit, probesWhileHeld = 0
        const proxy = createTcpServer(front => {
          const back = connect(Number(db.port || 5432), db.hostname)
          let writing = false, dropping = false, detached = false, submitted = false
          sockets.add(front).add(back)
          front.on('error', () => front.destroy())
          back.on('error', () => back.destroy())
          front.on('close', () => { sockets.delete(front); if (!detached) back.destroy() })
          back.on('close', () => { sockets.delete(back); front.destroy() })
          front.on('data', async data => {
            const query = data[0] === 0x51 ? data.subarray(5, -1).toString() : ''
            if (query.includes('AS other_sessions') && releaseCommit) probesWhileHeld++
            if (query.endsWith('READ WRITE')) {
              writing = true
              if (fault === 'before-write') { fault = ''; front.destroy(); return }
              if (fault === 'publish') {
                fault = ''
                front.pause()
                try { landed = await submit('old-peer') } catch { front.destroy(); return }
                front.resume()
              }
            }
            if (writing && query === 'COMMIT') {
              if (fault === 'before-commit') { fault = ''; front.destroy(); return }
              if (fault === 'drop') { fault = ''; dropping = true }
              if (fault === 'late') {
                fault = ''; detached = true
                releaseCommit = () => { releaseCommit = undefined; submitted = true; back.write(data) }
                front.destroy(); return
              }
            }
            back.write(data)
          })
          back.on('data', data => {
            if (submitted) back.end()
            else if (dropping) front.destroy()
            else if (!detached) front.write(data)
          })
        })
        await new Promise(done => proxy.listen(0, '127.0.0.1', done))
        onTestFinished(async () => { for (const socket of sockets) socket.destroy(); await new Promise(done => proxy.close(done)) })
        const helper = 'source scripts/enrollment-rotation/outbound-producer.sh'
        const shell = async (cmd, resume = true) => {
          try {
            const result = await promisify(execFile)('bash', ['-c', `set -Eeuo pipefail\n${helper}\n${resume ? 'source "$WORK/state.sh"' : 'prepare_rotation'}\n${cmd}`], {
              timeout: 18_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, RUNTIME_URL: runtimeUrl,
                WORK: work, CONSOLE_KUBECONFIG: 'console', TARGET_KUBECONFIG: 'target', CONSOLE_NS: 'console', DB: 'db', DB_SECRET: 'database',
                PGPORT: String(proxy.address().port), NS: 'observations', OBS: 'observer', CHART: chart, EXPECTED_UID: outboundUid,
                CHART_SHA256: createHash('sha256').update('chart fixture').digest('hex'), ENVIRONMENT: scope.environmentId,
                TENANT: scope.tenantId, ROUTE: clusterName, CLUSTER: clusterName, INTENT: oldIntent, OPERATOR: 'operator', CHANGE: 'CHANGE-123' },
            })
            return { code: 0, ...result }
          } catch (failure) { return { code: failure.code, stderr: failure.stderr, stdout: failure.stdout } }
        }
        const ok = async (command, resume) => {
          const result = await shell(command, resume)
          expect(result.code, result.stderr).toBe(0)
          return result.stdout
        }
        await ok('stage_leaf', false)
        const now = new Date(Date.now() - 10_000).toISOString(), end = new Date(Date.now() + 900_000).toISOString()
        await ok(`approve_manifest '${now}' '${end}'`)
        const digest = createHash('sha256').update(readFileSync(join(work, 'approval.json'))).digest('hex')
        const forward = `helm_forward ${digest}`, repin = `repin_forward ${digest}`, back = `go_back ${digest}`
        const closed = `date() { if [[ "$*" == +%s ]]; then command date -d '+30 minutes' +%s; else command date "$@"; fi; }; `
        const pin = async name => expect((await rowOf(clusterName)).peer_fingerprint).toBe(fp(name))
        const fail = async (command, message) => {
          const result = await shell(command)
          expect(result.code).not.toBe(0)
          if (message) expect(result.stderr).toMatch(message)
        }
        const status = async (state, next, prefix = '') => {
          const result = await ok(`${prefix}rotation_status`)
          expect(result).toContain(state)
          expect(result).toContain(`Next: ${next}`)
        }
        let alreadyBack = false
        if (scenario === 'baseline drift with idle session') {
          const idle = new pg.Client({ connectionString: runtimeUrl, application_name: 'enrollment-row' })
          await idle.connect()
          onTestFinished(() => idle.end())
          expect((await runtime.query('SELECT state FROM pg_stat_activity WHERE pid=$1', [idle.processID])).rows).toEqual([{ state: 'idle' }])
          put('mounted', 'drift')
          await status('H=baseline (deployed) S=other P=old', 'go_back DIGEST')
          await fail(forward)
          await ok(back)
          expect(get('history')).toHaveLength(2)
          alreadyBack = true
        } else if (scenario === 'killed Helm') {
          put('upgrade-fault', 'kill')
          await fail(forward)
          expect(get('history')[0].status).toBe('deployed')
          expect(get('history')[1].description).toBe('Preparing upgrade')
          await status('H=ours (pending-upgrade) S=new P=old', 'go_back DIGEST')
          await fail(repin)
          await ok(back)
          alreadyBack = true
        } else if (scenario === 'killed helper') {
          put('upgrade-fault', 'orphan')
          const running = shell(forward)
          await vi.waitFor(() => expect(get('helm-parent')).toBeGreaterThan(1), { timeout: 7000, interval: 30 })
          process.kill(get('helm-parent'), 'SIGKILL')
          try { await fail(back, /holds its lock/) } finally { put('finish-upgrade', true) }
          expect((await running).code).not.toBe(0)
          await status('H=ours (deployed) S=new P=old', 'repin_forward DIGEST')
          await ok(back)
          alreadyBack = true
        } else {
          if (scenario === 'normal') put('evicted', true)
          await ok(forward)
          if (scenario === 'window closes before pin') {
            await status('H=ours (deployed) S=new P=old', 'go_back DIGEST', closed)
            await fail(closed + repin)
            await ok(closed + back)
            alreadyBack = true
          }
        }

        if (!alreadyBack) {
          const staged = get('mounted'), secret = get(`secret-${staged}`)
          writeFileSync(file('joined-peer.crt'), Buffer.from(secret.data['tls.crt'], 'base64'))
          writeFileSync(file('joined-peer.key'), Buffer.from(secret.data['tls.key'], 'base64'), { mode: 0o600 })
          const before = await json()
          if (scenario === 'late commit') {
            fault = 'late'
            await fail(repin, /commit was not confirmed/i)
            await pin('old-peer')
            expect(await run('inspect', { environment: scope.environmentId, tenant: scope.tenantId, route: clusterName }, runtime))
              .toMatchObject({ otherSessions: 1 })
            const restore = shell(back)
            try {
              await vi.waitFor(() => expect(probesWhileHeld).toBeGreaterThanOrEqual(2), { timeout: 6500, interval: 20 })
              expect(get('history')).toHaveLength(2)
              expect(get('mounted')).toBe(staged)
            } finally { releaseCommit?.() }
            const result = await restore
            expect(result.code, result.stderr).toBe(0)
            expect(JSON.parse(result.stdout).direction).toBe('rollback')
            expect(await json()).toBe(before)
          } else {
            if (scenario === 'normal') {
              fault = 'publish'
              await fail(repin, /operation ID does not match.*database was not changed/i)
              expect(landed).toBe(204)
              expect(await json()).not.toBe(before)
            } else {
              for (const mode of ['before-write', 'before-commit']) {
                fault = mode
                await fail(repin)
                await pin('old-peer')
                expect(await json()).toBe(before)
              }
            }
            await pin('old-peer')
            const beforePin = await json()
            if (scenario === 'lost commits') {
              fault = 'drop'
              await fail(repin, /commit was not confirmed/i)
              expect(await ok(repin)).toMatch(/already applied/)
              const inferred = JSON.parse(readFileSync(join(work, 'forward-outcome.json')))
              expect(inferred).toMatchObject({ attribution: 'unknown', manifestDigest: digest })
              expect(inferred).not.toHaveProperty('operationId')
            } else await ok(repin)
            await pin('joined-peer')
            expect(await json()).toBe(beforePin)
            await status('H=ours (deployed) S=new P=new', 'wait_observation forward', closed)
            expect(await submit('old-peer')).toBe(403)
            expect(await submit('joined-peer')).toBe(204)
            await ok('OBS_WAIT_SECONDS=0 wait_observation forward')

            const history = get('history')
            put('history', [...history, release(7, 'superseded', 'Foreign upgrade', 'foreign'), release(8, 'deployed', 'Rollback to 5', 'old')])
            put('mounted', 'old')
            await fail(back, /manual recovery/)
            expect(get('history')).toHaveLength(4)
            put('history', history)
            put('mounted', staged)
            const beforeRollback = await json()
            if (scenario === 'normal') {
              put('rollback-fault', 'timeout')
              await fail(closed + back, /deadline exceeded/)
              await status('H=baseline-incomplete (failed) S=old P=new', 'go_back DIGEST', closed)
              await pin('joined-peer')
              rmSync(join(dir, 'rollback-fault'))
            }
            await ok(closed + back)
            expect(await json()).toBe(beforeRollback)
          }
          expect(await submit('joined-peer')).toBe(403)
        }
        const revisions = get('history').length, lastWrite = await revision()
        await ok(closed + back)
        expect(get('history')).toHaveLength(revisions)
        expect(await revision()).toBe(lastWrite)
        expect(await submit('old-peer')).toBe(204)
        await ok('OBS_WAIT_SECONDS=0 wait_observation back')
        await status('H=baseline (deployed) S=old P=old', 'wait_observation back')
        await fail(forward)
        await fail(repin)
        await pin('old-peer')
        expect(await audits()).toEqual([])
      }, 120_000)

      it('permits forward recovery from an expired stored leaf', async () => {
        await update('server_certificate=$2, peer_fingerprint=$3', pem('expired-peer'), fp('expired-peer'))
        const input = args('expired-peer')
        const approved = await plan(input)
        await expect(apply(input, approved.operationId)).resolves.toMatchObject({ changed: 1 })
        expect(await submit('new-peer')).toBe(204)
      })

      it('times out if another connection holds the row lock', async () => {
        const approved = await plan(args())
        const blocker = await pool.connect()
        try {
          await blocker.query('BEGIN')
          await blocker.query('SELECT 1 FROM ok_console.cluster_enrollments WHERE intent_id=$1 FOR UPDATE', [oldIntent])
          const input = { ...args(), 'operation-id': approved.operationId }
          await refused('outbound-repin', input, /Another session holds the row/, runtime)
          await kill('concurrent lock', ["SET LOCAL lock_timeout='3s'; ", ''], 'outbound-repin', input, /Another session holds the row/,
            { fallback: /operation failed \(57014\)/ })
        } finally {
          await blocker.query('ROLLBACK')
          blocker.release()
        }
      })

      it('rechecks the pin after a competing transaction commits', async () => {
        const race = async (operation) => {
          const approved = await plan(args())
          const competitor = await pool.connect()
          try {
            await competitor.query('BEGIN')
            await competitor.query('UPDATE ok_console.cluster_enrollments SET server_certificate=$2, peer_fingerprint=$3 WHERE intent_id=$1',
              [oldIntent, pem('third-peer'), fp('third-peer')])
            const result = operation(runtime, ['outbound-repin', ...flags({ ...args(), 'operation-id': approved.operationId })])
              .then(value => ({ value }), error => ({ error }))
            // Release the competing writer only after the operation has reached its first row lock.
            await vi.waitFor(async () => {
              const { rows: [session] } = await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [runtime.processID])
              expect(session?.wait_event_type).toBe('Lock')
            }, { timeout: 1000, interval: 20 })
            await competitor.query('COMMIT')
            return await result
          } finally {
            await competitor.query('ROLLBACK')
            competitor.release()
          }
        }
        expect((await race(runOperation)).error?.message).toMatch(/stored leaf/)
        expect(await rowOf(clusterName)).toMatchObject({ peer_fingerprint: fp('third-peer') })
        await update('server_certificate=$2, peer_fingerprint=$3', pem('old-peer'), fp('old-peer'))
        const edit = ["${lock ? 'FOR UPDATE' : ''}", "${''}"]
        expect((await race(await mutation(edit))).value).toMatchObject({ changed: 1 })
        expect(await rowOf(clusterName)).toMatchObject({ peer_fingerprint: fp('new-peer') })
        killed('competing repin overwrites the winner without the read lock', edit)
      })

      it('rechecks a revocation between plan and write', async () => {
        const approved = await plan(args())
        expect(await deregister(oldIntent)).toBe(true)
        const input = { ...args(), 'operation-id': approved.operationId }
        await refused('outbound-repin', input, /not active/, runtime)
        await kill('revoked between plan and repin', invalidRepinGuards.revoked, 'outbound-repin', input, /not active/,
          { fallback: /operation ID does not match/ })
      })

      it('rejects a plan for a different pin, metadata, or a pre-rotation row version', async () => {
        const input = args()
        const approved = await plan(input)
        const operationArgs = { 'operation-id': approved.operationId }
        for (const foreign of [args('old-peer', 'third-peer'), { ...input, operator: 'someone-else' },
          { ...input, change: 'OTHER-123' }, { ...input, direction: 'rollback' }]) {
          await refused('outbound-repin', { ...foreign, ...operationArgs }, /operation ID does not match/, runtime)
        }
        await apply(input, approved.operationId)
        const reverse = args('new-peer', 'old-peer', 'rollback')
        await apply(reverse, (await plan(reverse)).operationId)
        const reused = { ...input, ...operationArgs }
        await refused('outbound-repin', reused, /operation ID does not match/, runtime)
        await kill('reused ID after reversal', ["operationId !== args['operation-id'] || ", ""],
          'outbound-repin', reused, /operation ID does not match/, { writes: true })
      })

      it('refuses an operation ID for a different row', async () => {
        const other = await rowOf('other')
        await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method='Outbound',
          peer_fingerprint=$2, server_certificate=$3, outbound_observed_at=clock_timestamp() WHERE intent_id=$1`,
        [other.intent_id, fp('third-peer'), pem('third-peer')])
        const foreign = { ...args('third-peer'), route: 'other', 'cluster-name': 'other', uid: other.cluster_uid, intent: other.intent_id }
        const approved = await plan(foreign)
        const input = { ...args(), 'operation-id': approved.operationId }
        await refused('outbound-repin', input, /operation ID does not match/, runtime)
        await kill('foreign operation ID', ["operationId !== args['operation-id'] || ", ""], 'outbound-repin', input, /operation ID does not match/, { writes: true })
      })

      it('refuses an expired unchanged plan under the row lock', async () => {
        const input = args()
        const approved = await plan(input)
        const late = { query: async (text, values) => {
          const result = await runtime.query(text, values)
          if (text.includes('AS "databaseTime"')) result.rows[0].databaseTime = new Date(Number(approved.operationId.split('.')[0]) + 601_000)
          return result
        } }
        const command = { ...input, 'operation-id': approved.operationId }
        await refused('outbound-repin', command, /has expired/, late)
        await kill('plan lifetime', [' || now - planned > PLAN_LIFETIME_MS', ''], 'outbound-repin', command, /has expired/,
          { writes: true, connection: late })
      })

      it('refuses a leaf that verifies with its own key but was not self-issued', async () => {
        const input = args('old-peer', 'different-issuer')
        const certificate = new X509Certificate(pem('different-issuer'))
        expect(certificate.verify(certificate.publicKey)).toBe(true)
        expect(certificate.subject).not.toBe(certificate.issuer)
        const edit = ['to.subject !== to.issuer || ', '']
        await refused('repin-plan', input, /not a valid self-signed Outbound leaf/, runtime)
        const mutated = await mutation(edit)
        const approved = await mutated(runtime, ['repin-plan', ...flags(input)])
        const command = { ...input, 'operation-id': approved.operationId }
        await refused('outbound-repin', command, /not a valid self-signed Outbound leaf/, runtime)
        await kill('leaf must be self-issued', edit, 'outbound-repin', command, /not a valid self-signed Outbound leaf/, { writes: true })
      })

      it('refuses both operations without UPDATE while inspection succeeds', async () => {
        const input = args()
        const approved = await plan(input)
        await pool.query(`REVOKE UPDATE ON ok_console.cluster_enrollments FROM ${role}`)
        try {
          await expect(run('inspect', { environment: input.environment, tenant: input.tenant, route: input.route }, runtime))
            .resolves.toMatchObject({ intent: oldIntent })
          await refused('repin-plan', input, /cannot update/, runtime)
          await refused('outbound-repin', { ...input, 'operation-id': approved.operationId }, /cannot update/, runtime)
          await kill('login without UPDATE', ["if (!grants.pin) refuse('This database login cannot update the enrollment table.')\n  const { row, version }",
            "if (false) refuse('This database login cannot update the enrollment table.')\n  const { row, version }"], 'repin-plan', input, /cannot update/,
          { writeFallback: /operation failed \(42501\)/ })
        } finally { await pool.query(`GRANT UPDATE ON ok_console.cluster_enrollments TO ${role}`) }
      })
    })

    const phases = {
      'revoked only': async () => ['revoked', oldIntent, outboundUid, 'old-peer'],
      'pending unbound': async () => ['pending', await begin(), null, null],
      'bound before Helm': async () => { const intent = await begin(); await grant(intent, 'new-peer'); return ['bound', intent, outboundUid, 'new-peer'] },
      // The rollout failed after the new Producer had been bound but before it could submit; an old Pod may still be retrying.
      'failed rollout': async () => {
        const intent = await begin()
        await grant(intent, 'new-peer')
        expect(await submit('old-peer')).toBe(403)
        await pool.query(`UPDATE ok_console.cluster_enrollments SET expires_at=clock_timestamp() - interval '1 minute' WHERE intent_id=$1`, [intent])
        return ['bound', intent, outboundUid, 'new-peer']
      },
      'activated replacement': async () => {
        const intent = await begin()
        await grant(intent, 'new-peer')
        expect(await submit('new-peer')).toBe(204)
        return ['activated', intent, outboundUid, 'new-peer']
      },
      'replacement already deregistered': async () => {
        const intent = await begin()
        await grant(intent, 'new-peer')
        expect(await deregister(intent)).toBe(true)
        return ['revoked', intent, outboundUid, 'new-peer']
      },
    }

    it.each(Object.keys(phases))('restores the old enrollment from: %s', async (name) => {
      // The old Producer keeps submitting between the capture and the deregistration.
      expect(await submit('old-peer')).toBe(204)
      expect(await deregister(oldIntent)).toBe(true)
      const [originalAudit] = await audits()
      expect(Date.parse(originalAudit.last_observed_at)).toBeGreaterThan(Date.parse(baseline.outbound_observed_at))
      const state = await phases[name]()
      const before = await table()
      const auditsBefore = await audits()
      const result = await run('restore-outbound', restoreArgs(...state))
      const replaced = state[0] !== 'revoked'
      expect(result).toMatchObject({ changed: 1, replacementAudited: replaced ? 1 : 0, replaced: state[1], after: [fp('old-peer')] })

      const row = await rowOf(clusterName)
      expect(row).toEqual({ ...baseline, intent_id: result.recoveryIntent, enrollment_session_id: null, outbound_snapshot: null,
        outbound_observed_at: originalAudit.last_observed_at })
      expect(others(await table(), clusterName)).toEqual(others(before, clusterName))
      const after = await audits()
      expect(after).toHaveLength(auditsBefore.length + (replaced ? 1 : 0))
      expect(after).toEqual(expect.arrayContaining(auditsBefore))
      expect(after).toContainEqual(originalAudit)
      expect(after.map(item => item.intent_id)).not.toContain(result.recoveryIntent)
      if (replaced) expect(after.find(item => item.intent_id === state[1])).toMatchObject({ revoked_by: 'rotation-operator', route_id: clusterName })

      // Before the first submission the registration status still answers, from the audited observation time.
      const status = await registrationStatus()
      expect(status).toMatchObject([200, { outbound: { connections: [{ clusterName, state: 'Current' }] } }])
      if (state[1] !== oldIntent) expect(await submit('new-peer')).toBe(403)
      const observed = Date.parse(originalAudit.last_observed_at)
      for (const replayed of [observed - 1, observed]) expect(await submit('old-peer', new Date(replayed).toISOString())).toBe(409)
      expect(await rowOf(clusterName)).toEqual(row)
      expect(await submit('old-peer')).toBe(204)
      expect(await rowOf(clusterName)).toMatchObject({ intent_id: result.recoveryIntent, activated_at: baseline.activated_at,
        outbound_observed_at: expect.any(String) })
      expect(await deregister(result.recoveryIntent)).toBe(true)
      expect((await audits()).map(item => item.intent_id)).toContain(result.recoveryIntent)
      expect(await submit('old-peer')).toBe(403)
    })

    it('restores a former Pull route whose pending replacement still reserves the UID and old certificate', async () => {
      await pool.query('TRUNCATE ok_console.cluster_enrollments, ok_console.cluster_deregistration_audit')
      const pullIntent = await pull('physical', outboundUid, pem('old'))
      expect(await store.revoke({ routeId: 'physical', ...scope, subjectId: 'revoker', intent: pullIntent })).toBe(true)
      const pullRoute = { id: 'physical', expectedClusterUid: outboundUid }
      oldIntent = await begin({ pullRoute })
      await grant(oldIntent, 'old-peer')
      expect(await submit('old-peer')).toBe(204)
      baseline = await rowOf('physical')
      expect(baseline).toMatchObject({ outbound_cluster_name: clusterName, inventory_retired: true })
      capturePath = join(captures, 'former-pull.json')
      await captureRow()
      expect(await deregister(oldIntent)).toBe(true)
      const pending = await begin({ pullRoute })
      await expect(run('inspect', { environment: scope.environmentId, tenant: scope.tenantId, route: 'physical' }))
        .resolves.toMatchObject({ phase: 'pending', uid: outboundUid, peer: 'none', clusterName })
      const { recoveryIntent } = await run('restore-outbound', restoreArgs('pending', pending, outboundUid, null))
      expect(await rowOf('physical')).toEqual({ ...baseline, intent_id: recoveryIntent, enrollment_session_id: null,
        outbound_snapshot: null })
      expect(await submit('old-peer')).toBe(204)
    })

    it('refuses a second restore, an enrollment that was never deregistered and every foreign current state', async () => {
      await refused('restore-outbound', restoreArgs('activated', oldIntent, outboundUid, 'old-peer'), /never deregistered/)
      await deregister(oldIntent)
      const intent = await begin()
      await refused('restore-outbound', restoreArgs('pending', randomUUID(), null, null), /different intent than expected/)
      await refused('restore-outbound', restoreArgs('bound', intent, null, null), /row is pending, not bound/)
      await refused('restore-outbound', restoreArgs('pending', intent, outboundUid, null), /different cluster UID than expected/)
      await grant(intent, 'new-peer')
      await refused('restore-outbound', restoreArgs('bound', intent, outboundUid, 'third-peer'), /different peer than expected/)
      await refused('restore-outbound', { ...restoreArgs('bound', intent, outboundUid, 'new-peer'), route: 'other' }, /different scope or route/)
      await run('restore-outbound', restoreArgs('bound', intent, outboundUid, 'new-peer'))
      await refused('restore-outbound', restoreArgs('bound', intent, outboundUid, 'new-peer'), /different intent than expected/)
    })

    it('restores the captured values and clears the replacement ones when every one of them differs', async () => {
      await deregister(oldIntent)
      const [{ last_observed_at: observed }] = await audits()
      const intent = await begin()
      await grant(intent, 'new-peer')
      // An already revoked replacement: the Console statement does not run again, so only the restore can clear its values.
      await deregister(intent)
      const changed = { subject_id: 'someone-else', authorization_revision: 'later', authentication_method: 'Local', outbound_cluster_name: clusterName,
        enrollment_session_id: 'later-session', terminal_grant_digest: 'later-digest', terminal_grant_challenge: 'later-challenge', terminal_grant_uid: uid,
        terminal_grant_peer: fp('third-peer'), terminal_grant_expires_at: '2030-01-01T00:00:00+00:00', outbound_snapshot: { later: true } }
      const names = Object.keys(changed)
      await pool.query(`UPDATE ok_console.cluster_enrollments SET ${names.map((name, index) => `${name}=$${index + 2}`).join(', ')} WHERE intent_id=$1`,
        [intent, ...Object.values(changed)])
      expect(await rowOf(clusterName)).toMatchObject(changed)
      const { recoveryIntent } = await run('restore-outbound', restoreArgs('revoked', intent, outboundUid, 'new-peer'))
      const row = await rowOf(clusterName)
      expect(row).toEqual({ ...baseline, intent_id: recoveryIntent, enrollment_session_id: null, outbound_snapshot: null, outbound_observed_at: observed })
      for (const name of names.filter(item => item.startsWith('terminal_grant_'))) expect(row[name]).toBeNull()
    })

    it('refuses when the Console statement does not deregister the replacement', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await pool.query(`CREATE FUNCTION skip_revoke() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
        CREATE TRIGGER skip_revoke BEFORE UPDATE ON ok_console.cluster_enrollments FOR EACH ROW EXECUTE FUNCTION skip_revoke()`)
      try { await refused('restore-outbound', restoreArgs('pending', intent, null, null), /could not be deregistered/) } finally {
        await pool.query('DROP TRIGGER skip_revoke ON ok_console.cluster_enrollments; DROP FUNCTION skip_revoke()')
      }
    })

    it('refuses a replacement bound to another cluster and a row that changed its name or method', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await grant(intent, 'new-peer', uid)
      await refused('restore-outbound', restoreArgs('bound', intent, uid, 'new-peer'), /foreign cluster/)
      await pool.query(`UPDATE ok_console.cluster_enrollments SET outbound_cluster_name='renamed' WHERE intent_id=$1`, [intent])
      await refused('restore-outbound', restoreArgs('bound', intent, uid, 'new-peer'), /effective name/)
      await pool.query('UPDATE ok_console.cluster_enrollments SET outbound_cluster_name=NULL WHERE intent_id=$1', [intent])
      await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method='Pull' WHERE intent_id=$1`, [intent])
      await refused('restore-outbound', restoreArgs('bound', intent, uid, 'new-peer'), /changed its method/)
    })

    it.each([
      ['UID', async () => pull('holder', outboundUid, pem('foreign'))],
      ['fingerprint', async () => pool.query(`UPDATE ok_console.cluster_enrollments SET peer_fingerprint=$1 WHERE route_id='other'`, [fp('old-peer')])],
    ])('refuses when another active row holds the %s', async (_, occupy) => {
      await deregister(oldIntent)
      await occupy()
      await refused('restore-outbound', restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), /Another active enrollment holds this UID or fingerprint/)
    })

    it.each(['console_cluster_enrollment_live_uid', 'console_cluster_enrollment_live_peer'])('refuses without the unique index %s', async (index) => {
      await deregister(oldIntent)
      const { rows: [{ definition }] } = await pool.query(`SELECT pg_get_indexdef(('ok_console.'||$1)::regclass) AS definition`, [index])
      await pool.query(`DROP INDEX ok_console.${index}`)
      try { await refused('restore-outbound', restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), /unique indexes/) } finally { await pool.query(definition) }
    })

    it.each([
      ['without its predicate', 'console_cluster_enrollment_live_peer', 'UNIQUE', '(peer_fingerprint, intent_id)'],
      ['on other columns', 'console_cluster_enrollment_live_uid', 'UNIQUE', '(environment_id, cluster_uid, intent_id) WHERE revoked_at IS NULL AND cluster_uid IS NOT NULL'],
      ['with another predicate', 'console_cluster_enrollment_live_uid', 'UNIQUE', '(environment_id, cluster_uid) WHERE revoked_at IS NULL AND cluster_uid IS NOT NULL AND activated_at IS NULL'],
      ['that is not unique', 'console_cluster_enrollment_live_peer', '', '(peer_fingerprint) WHERE revoked_at IS NULL AND peer_fingerprint IS NOT NULL'],
    ])('refuses an index of the same name %s', async (_, index, unique, rest) => {
      await deregister(oldIntent)
      const { rows: [{ definition }] } = await pool.query(`SELECT pg_get_indexdef(('ok_console.'||$1)::regclass) AS definition`, [index])
      await pool.query(`DROP INDEX ok_console.${index}; CREATE ${unique} INDEX ${index} ON ok_console.cluster_enrollments ${rest}`)
      try { await refused('restore-outbound', restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), /missing or different/) } finally {
        await pool.query(`DROP INDEX ok_console.${index}; ${definition}`)
      }
    })

    it.each(['environment_id', 'tenant_id', 'route_id', 'connection_method', 'cluster_uid', 'requested_at', 'activated_at', 'last_observed_at', 'revoked_at'])(
      'refuses when the audit entry of the deregistered replacement differs in %s', async (column) => {
        await deregister(oldIntent)
        const intent = await begin()
        await grant(intent, 'new-peer')
        await deregister(intent)
        const value = { cluster_uid: uid, connection_method: 'Pull' }[column] ?? (column.endsWith('_at') ? '2020-01-01' : 'changed')
        await pool.query(`UPDATE ok_console.cluster_deregistration_audit SET ${column}=$1 WHERE intent_id=$2`, [value, intent])
        await refused('restore-outbound', restoreArgs('revoked', intent, outboundUid, 'new-peer'), /without a matching audit entry/)
      })

    it('keeps a restored row from the replacement that submits while the restore holds the lock', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await grant(intent, 'new-peer')
      let submission
      const paused = { query: async (text, values) => {
        const result = await client.query(text, values)
        if (/FOR UPDATE/.test(text)) {
          submission = submit('new-peer')
          await expect.poll(async () => (await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname=$1 AND wait_event_type='Lock'`, [database])).rows[0].count, { timeout: 5_000 }).toBe(1)
        }
        return result
      } }
      const { recoveryIntent, observedAt } = await run('restore-outbound', restoreArgs('bound', intent, outboundUid, 'new-peer'), paused)
      expect(await submission).toBeGreaterThanOrEqual(400)
      expect(await rowOf(clusterName)).toEqual({ ...baseline, intent_id: recoveryIntent, enrollment_session_id: null, outbound_snapshot: null, outbound_observed_at: observedAt })
    })

    it('refuses when an activation commits while the restore waits for the lock, and reports the clock before the row', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await grant(intent, 'new-peer')
      const place = { environment: scope.environmentId, tenant: scope.tenantId, route: clusterName }
      const statements = []
      const recorded = { query: (text, values) => { statements.push(text); return client.query(text, values) } }
      // The state that would authorize a rollback.
      const { phase, databaseEpoch } = await run('inspect', place, recorded)
      expect(phase).toBe('bound')
      expect(Math.abs(databaseEpoch - (await pool.query('SELECT extract(epoch FROM clock_timestamp())::float8 AS now')).rows[0].now)).toBeLessThan(10)
      expect(statements.findIndex(text => text.includes('clock_timestamp()'))).toBeLessThan(statements.findIndex(text => text.includes('FROM ok_console.cluster_enrollments')))
      const producer = await pool.connect()
      try {
        await producer.query('BEGIN')
        await producer.query(`UPDATE ok_console.cluster_enrollments SET activated_at=clock_timestamp(), outbound_observed_at=clock_timestamp()
          WHERE intent_id=$1`, [intent])
        const restore = run('restore-outbound', restoreArgs(phase, intent, outboundUid, 'new-peer')).then(() => 'restored', error => error.message)
        await expect.poll(async () => (await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname=$1 AND wait_event_type='Lock'`, [database])).rows[0].count, { timeout: 2_500, interval: 20 }).toBe(1)
        const audited = await audits()
        await producer.query('COMMIT')
        const activated = await rowOf(clusterName)
        expect(await restore).toMatch(/row is activated, not bound\. The database was not changed/)
        expect(await rowOf(clusterName)).toEqual(activated)
        expect(activated).toMatchObject({ intent_id: intent, revoked_at: null })
        expect(await audits()).toEqual(audited)
      } finally {
        await producer.query('ROLLBACK').catch(() => {})
        producer.release()
      }
    })

    it('refuses when the replacement submitted before the restore took the lock', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await grant(intent, 'new-peer')
      const args = restoreArgs('bound', intent, outboundUid, 'new-peer')
      expect(await submit('new-peer')).toBe(204)
      await refused('restore-outbound', args, /row is activated, not bound/)
    })

    it('leaves no partial capture behind when the file cannot be written', async () => {
      const handle = await open(capturePath)
      const sync = vi.spyOn(Object.getPrototypeOf(handle), 'sync').mockRejectedValueOnce(new Error('no space left'))
      await handle.close()
      try {
        await refused('capture', { ...identity(), method: 'Outbound', out: join(captures, 'partial.json') }, /could not be written\. The database was not changed/)
        expect(sync).toHaveBeenCalledTimes(1)
      } finally { sync.mockRestore() }
      expect(readdirSync(captures)).toEqual(['row.json'])
    })

    it.each(['intent_id', 'environment_id', 'tenant_id', 'route_id', 'connection_method', 'cluster_uid', 'registered_by', 'requested_at', 'activated_at'])(
      'refuses when the audit entry differs in %s', async (column) => {
        await deregister(oldIntent)
        const value = { intent_id: randomUUID(), cluster_uid: uid, requested_at: '2020-01-01', activated_at: '2020-01-01', connection_method: 'Pull' }[column] ?? 'changed'
        await pool.query(`UPDATE ok_console.cluster_deregistration_audit SET ${column}=$1`, [value])
        await refused('restore-outbound', restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), /audit does not match/)
      })

    it.each([
      ['no', 'NULL::timestamptz', /no last observation/],
      ['an earlier', "outbound_observed_at - interval '1 millisecond'", /earlier than the captured/],
      ['a future', "clock_timestamp() + interval '1 minute'", /in the future/],
    ])('refuses when the audit entry has %s last observation', async (_, value, message) => {
      await deregister(oldIntent)
      await pool.query(`UPDATE ok_console.cluster_deregistration_audit SET last_observed_at=(SELECT ${value} FROM ok_console.cluster_enrollments WHERE intent_id=$1)`, [oldIntent])
      await refused('restore-outbound', restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), message)
    })

    it('refuses a missing audit entry for the old or the current intent', async () => {
      await deregister(oldIntent)
      const intent = await begin()
      await deregister(intent)
      await pool.query('DELETE FROM ok_console.cluster_deregistration_audit WHERE intent_id=$1', [intent])
      await refused('restore-outbound', restoreArgs('revoked', intent, null, null), /revoked without a matching audit entry/)
      await pool.query('DELETE FROM ok_console.cluster_deregistration_audit')
      await refused('restore-outbound', restoreArgs('revoked', intent, null, null), /audit does not match/)
    })

    it('refuses a capture that differs from the independent baseline', async () => {
      await deregister(oldIntent)
      const args = restoreArgs('revoked', oldIntent, outboundUid, 'old-peer')
      await refused('restore-outbound', { ...args, environment: 'other' }, /different scope or route/)
      await refused('restore-outbound', { ...args, tenant: 'other-tenant' }, /different scope or route/)
      await refused('restore-outbound', { ...args, 'cluster-name': 'other' }, /different effective cluster name/)
      await refused('restore-outbound', { ...args, uid }, /different cluster UID/)
      await refused('restore-outbound', { ...args, intent: randomUUID() }, /different intent/)
      await refused('restore-outbound', { ...args, fingerprint: fp('new-peer') }, /different certificate/)
      chmodSync(capturePath, 0o640)
      await refused('restore-outbound', args, /accessible to its owner only/)
      chmodSync(capturePath, 0o600)
      appendFileSync(capturePath, ' ')
      await refused('restore-outbound', args, /recorded SHA-256/)
      await refused('restore-outbound', { ...args, capture: join(captures, 'absent') }, /cannot be read/)
    })

    const forged = (change) => {
      const content = JSON.stringify({ ...baseline, ...change })
      const path = join(captures, `${randomUUID()}.json`)
      writeFileSync(path, content, { mode: 0o600 })
      return { ...restoreArgs('revoked', oldIntent, outboundUid, 'old-peer'), capture: path, 'capture-sha256': createHash('sha256').update(content).digest('hex') }
    }
    it('refuses a capture that is not an active Outbound row with one matching live client certificate', async () => {
      await deregister(oldIntent)
      await refused('restore-outbound', forged({ revoked_at: baseline.created_at }), /not active/)
      await refused('restore-outbound', forged({ outbound_observed_at: null }), /no accepted observation/)
      await refused('restore-outbound', forged({ connection_method: 'Pull' }), /not an Outbound/)
      await refused('restore-outbound', forged({ peer_fingerprint: fp('new-peer') }), /different certificate/)
      await refused('restore-outbound', forged({ server_certificate: pem('new-peer') }), /different certificate/)
      await refused('restore-outbound', forged({ server_certificate: pem('old-peer') + pem('new-peer') }), /different certificate/)
      await refused('restore-outbound', { ...forged({ server_certificate: pem('expired-peer'), peer_fingerprint: fp('expired-peer') }),
        fingerprint: fp('expired-peer') }, /recover forward/)
    })

    it('captures once into an owner-only file and refuses anything but the expected active row', async () => {
      expect(statSync(capturePath).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(capturePath, 'utf8'))).toEqual(baseline)
      const args = { ...identity(), method: 'Outbound', out: join(captures, 'second.json') }
      await refused('capture', { ...args, out: capturePath }, /already exists/)
      await refused('capture', { ...args, method: 'Pull' }, /not a Pull/)
      await refused('capture', { ...args, uid }, /different cluster UID/)
      await refused('capture', { ...args, intent: randomUUID() }, /different intent/)
      await refused('capture', { ...args, 'cluster-name': 'other' }, /different effective cluster name/)
      await refused('capture', { ...args, fingerprint: fp('new-peer') }, /different certificate/)
      await refused('capture', { ...args, out: join(captures, 'absent', 'row.json') }, /directory does not exist/)
      await refused('capture', { ...args, out: join(capturePath, 'row.json') }, /mode 0700/)
      const other = await rowOf('other')
      await refused('capture', { ...args, method: 'Pull', route: 'other', 'cluster-name': 'other', uid: other.cluster_uid, intent: other.intent_id,
        fingerprint: fp('new') }, /different certificate/)
      mkdirSync(join(captures, 'open'), { mode: 0o755 })
      await refused('capture', { ...args, out: join(captures, 'open', 'row.json') }, /mode 0700/)
      await pool.query('UPDATE ok_console.cluster_enrollments SET peer_fingerprint=$1 WHERE intent_id=$2', [fp('third-peer'), oldIntent])
      await refused('capture', args, /different certificate/)
      await pool.query('UPDATE ok_console.cluster_enrollments SET outbound_observed_at=NULL WHERE intent_id=$1', [oldIntent])
      await refused('capture', args, /no accepted observation/)
      expect(readdirSync(captures).sort()).toEqual(['open', 'row.json'])
      expect(readdirSync(join(captures, 'open'))).toEqual([])
    })

    it('refuses a login that could not finish a rotation or a rollback', async () => {
      const role = `rotation_${randomBytes(6).toString('hex')}`
      const limited = await pool.connect()
      try {
        await limited.query(`CREATE ROLE ${role}; GRANT USAGE ON SCHEMA ok_console TO ${role}; GRANT SELECT ON ok_console.cluster_enrollments TO ${role}`)
        const args = { ...identity(), method: 'Outbound', out: join(captures, 'limited.json') }
        const attempt = async (message) => { await limited.query(`SET ROLE ${role}`); await refused('capture', args, message, limited); await limited.query('RESET ROLE') }
        await attempt(/cannot update the enrollment table/)
        // The documented runtime grants: append-only access to the audit table.
        await limited.query(`GRANT INSERT, UPDATE ON ok_console.cluster_enrollments TO ${role}; GRANT INSERT ON ok_console.cluster_deregistration_audit TO ${role}`)
        await attempt(/cannot read and append the deregistration audit/)
        await limited.query(`GRANT SELECT ON ok_console.cluster_deregistration_audit TO ${role}`)
        await limited.query(`SET ROLE ${role}`)
        await expect(run('capture', args, limited)).resolves.toMatchObject({ captured: 1 })
      } finally {
        await limited.query(`RESET ROLE; DROP OWNED BY ${role}; DROP ROLE ${role}`)
        limited.release()
      }
    })

    it('runs as a command, prints one line and keeps sensitive values out of its output', async () => {
      await pool.query(`UPDATE ok_console.cluster_enrollments SET terminal_grant_digest='grant-digest-marker' WHERE intent_id=$1`, [oldIntent])
      const url = new URL(connectionString)
      const env = { PATH: process.env.PATH, PGPORT: url.port || '5432', PGUSER: url.username, PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: database }
      const command = (operation, values, change = {}) => promisify(execFile)(process.execPath, [tool, operation, ...flags(values)], { env: { ...env, ...change } })
        .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }))
      const out = join(captures, 'command.json')
      const place = { environment: scope.environmentId, tenant: scope.tenantId, route: clusterName }
      const results = [await command('inspect', place), await command('capture', { ...identity(), method: 'Outbound', out })]
      for (const result of results) {
        expect(result).toMatchObject({ code: 0, stderr: '' })
        expect(result.stdout.trim().split('\n')).toHaveLength(1)
      }
      expect(JSON.parse(results[0].stdout)).toMatchObject({ phase: 'activated', intent: oldIntent, peer: fp('old-peer') })
      const failures = [await command('inspect', { ...place, route: 'absent' }), await command('inspect', place, { PGPASSWORD: 'wrong-password-marker', PGDATABASE: 'absent' }),
        await command('inspect', place, { PGHOST: 'db.example.test' }),
        ...await Promise.all(['PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'].map(name => command('inspect', place, { [name]: '' })))]
      expect(failures.map(({ code, stdout, stderr }) => [code, stdout, stderr])).toEqual([
        [1, '', 'No enrollment row exists for this scope and route. The database was not changed.\n'], [1, '', 'The database connection failed.\n'],
        [1, '', 'Connect through a local port-forward; PGHOST must be unset or 127.0.0.1.\n'], ...Array(4).fill([1, '', 'Set PGPORT, PGUSER, PGPASSWORD and PGDATABASE.\n'])])
      // The markers are really in the row, so their absence from the output means something.
      for (const secret of secrets) {
        expect(readFileSync(out, 'utf8')).toContain(secret)
        for (const result of [...results, ...failures]) expect(result.stdout + result.stderr).not.toContain(secret)
      }
    })
  })
})
