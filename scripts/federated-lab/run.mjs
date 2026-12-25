// Federated OIDC Kubernetes access: disposable end-to-end qualification (Console program W8/W7).
//
//   Keycloak login → OpenKubes Console → Access tab → Federated OIDC kubeconfig → kubectl + kubelogin → Kubernetes API
//
// Everything is test-owned and removed at the end: a Keycloak 26.6.4 container (HTTPS), a PostgreSQL container, a kind
// cluster whose API server trusts Keycloak through a structured AuthenticationConfiguration (ADR-046 pilot shape), the
// unchanged OpenKubes Producer (primary catalogue + one UID-pinned Pull route, mTLS) and the Console BFF built from this
// tree's committed HEAD in a run-owned copy (the checkout's own dist/ is never written or deleted).
// Credentials are generated per run, passed to containers through 0600 env files (never argv) and redacted from every
// log line, check detail and evidence file. Every child process runs in its own process group and is stopped with
// SIGTERM, then SIGKILL, also on SIGINT/SIGTERM/SIGHUP; the run fails if any of its processes, port 8000, kind cluster
// or containers survive (changes by other workstreams during the run are reported separately).
// Product code is not modified. Two client-side deviations, both on the operator's side of the kubeconfig: the token
// cache is `none` instead of the macOS keyring, and kubelogin's browser opening is captured to drive the login.
//
// Usage: node scripts/federated-lab/run.mjs [evidenceDir]   (needs docker, kind, kubectl, kubelogin, python3.12, pnpm)
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import https from 'node:https'
import { createRedactor, portFree, stopProcessGroups } from './safety.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(`${ROOT}package.json`)
const { chromium } = require('@playwright/test')
const KEYCLOAK = 'quay.io/keycloak/keycloak@sha256:0aae0de7fca85525f727d3354df17896092de8bb26ae4c12d89c77e5df8cbce4'
const POSTGRES = 'postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685'
const KIND_NODE = 'kindest/node@sha256:7416a61b42b1662ca6ca89f02028ac133a309a2a30ba309614e8ec94d976dc5a'
// Immutable inputs: the pilot fixtures and the Producer source come from one recorded openkubes commit
// (LAB_OPENKUBES_REF, default the current origin/main resolved once), extracted with git archive into the run directory.
const PRODUCER_PATH = 'platform/console/observed-state-producer'
const PYTHON = process.env.LAB_PYTHON ?? '/opt/homebrew/bin/python3.12'
const DEADLINE = Date.now() + Number(process.env.LAB_TIMEOUT_MS ?? 20 * 60_000)
const ENVIRONMENT = 'lab', TENANT = 'platform', CLUSTER = 'okfed', ROUTE = 'okfed-pull', REALM = 'lab'
const CLIENT_IDENTITY = 'spiffe://openkubes.lab/console'
const HOSTING_NS = 'okfed-hosting'
// R1: workload Deployments the Pull route observes (app-a is alice's assigned namespace, app-b is not).
const INVENTORY = { 'app-a': ['web-a'], 'app-b': ['web-b'] }
const OPENKUBES = process.env.LAB_OPENKUBES_REPO ?? `${process.env.HOME}/Engineering/repos/OpenKubes/openkubes`
// The pilot fixtures (ADR-046 amendment, E1) applied only inside the disposable cluster; admin-binding.yaml never.
const OPENKUBES_COMMIT = execFileSync('git', ['-C', OPENKUBES, 'rev-parse', '--verify', `${process.env.LAB_OPENKUBES_REF ?? 'origin/main'}^{commit}`], { encoding: 'utf8' }).trim()
const pilotFixture = name => execFileSync('git', ['-C', OPENKUBES, 'show', `${OPENKUBES_COMMIT}:platform/access/pilot-byoh/${name}`], { encoding: 'utf8' })
// The maintained okdev runtime role model (non-superuser owner of the native lock functions), read from okdev.sh.
const okdevGrants = () => /psql_admin -v pw="\$\(cat "\$STATE\/pg-runtime"\)" >\/dev\/null <<'SQL'\n([\s\S]*?)\nSQL/.exec(readFileSync(`${ROOT}scripts/dev/okdev.sh`, 'utf8'))[1]
const id = randomBytes(3).toString('hex')
const names = { keycloak: `okfed-kc-${id}`, postgres: `okfed-pg-${id}`, kind: `okfed-${id}` }
const D = mkdtempSync(`${tmpdir()}/okfed-`)
const evidence = process.argv[2]
const out = { run: id, startedAt: new Date().toISOString(), inputs: { openkubesCommit: OPENKUBES_COMMIT }, checks: {}, notes: [] }
const users = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), dave: randomUUID() }
// Synthetic TOTP seeds (RFC 6238, SHA1, 6 digits, 30 s). dave has no OTP: his tokens carry amr [pwd] only.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const seeds = Object.fromEntries(['alice', 'bob', 'carol'].map(name => [name, Array.from(randomBytes(20), b => B32[b % 32]).join('')]))
const totp = seed => {
  const bits = [...seed].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = createHmac('sha1', key).update(counter).digest(); const o = h[19] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0')
}
const seedOf = username => seeds[username.replace(/^dev-/, '')]
// Keycloak login form: password, then the OTP step when the account has an OTP credential.
const keycloakLogin = async (page, username, password) => {
  await page.locator('#username').fill(username); await page.locator('#password').fill(password); await page.locator('#kc-login').click()
  const seed = seedOf(username)
  if (seed && await page.locator('#otp').waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
    await page.locator('#otp').fill(totp(seed)); await page.locator('#kc-login').click()
  }
}
const pw = Object.fromEntries(['alice', 'bob', 'carol', 'dave', 'admin', 'pg', 'client', 'canary'].map(name => [name, randomBytes(18).toString('base64url')]))
// The failure-path test supplies its own canary value to search the evidence for it.
if (process.env.LAB_CANARY) pw.canary = process.env.LAB_CANARY
// Process-group leaders (pids) this run started. A group stays owned until cleanup confirms the whole group is gone,
// also after its leader exited: descendants can outlive the leader in the same group.
const groups = new Set()
// Every generated secret, plus bearer and JWT shapes, is replaced before anything is logged or written as evidence.
const redact = createRedactor(() => [...Object.values(pw), ...Object.values(seeds)])

const left = () => Math.max(1000, DEADLINE - Date.now())
// Failures carry only the command name (error.command) for the safe failure code; arguments never reach the evidence.
const sh = (cmd, args, opts = {}) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', cwd: D, timeout: Math.min(opts.timeout ?? 120_000, left()), stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim() }
  catch (error) { error.command = cmd; throw error }
}
const put = (name, value, mode = 0o600) => { writeFileSync(`${D}/${name}`, typeof value === 'string' ? value : JSON.stringify(value, null, 1), { mode }); return `${D}/${name}` }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (label, probe, ms = 120_000, every = 1000) => {
  const stop = Math.min(Date.now() + ms, DEADLINE)
  for (;;) { try { if (await probe()) return } catch { /* retry */ } if (Date.now() > stop) throw new Error(`timeout: ${label}`); await sleep(every) }
}
const freePort = () => new Promise((resolve, reject) => { const s = createNetServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
const log = (...args) => console.log(`[okfed ${new Date().toISOString().slice(11, 19)}]`, ...args.map(arg => redact(typeof arg === 'string' ? arg : JSON.stringify(arg))))
const check = (name, pass, detail) => { const safe = redact(detail); out.checks[name] = { pass: Boolean(pass), ...(safe === undefined ? {} : { detail: safe }) }; log(pass ? 'PASS' : 'FAIL', name, safe ?? '') }
const pem = name => readFileSync(`${D}/${name}`, 'utf8')

// --- TLS: one lab CA; Keycloak, Console and primary Producer leaves; a self-signed Pull-route server certificate (pinned
// in the enrollment as the Producer's certificate); the Console's SPIFFE client certificate.
const tls = () => {
  const ssl = (...args) => sh('openssl', args)
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=okfed lab CA', '-keyout', 'ca.key', '-out', 'ca.pem')
  const leaf = (name, ext) => {
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.csr`)
    put(`${name}.ext`, ext)
    ssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', `${name}.ext`, '-out', `${name}.pem`)
  }
  leaf('keycloak', 'subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:host.docker.internal\nextendedKeyUsage=serverAuth\n')
  leaf('console', 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  leaf('primary', 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  leaf('client', `subjectAltName=URI:${CLIENT_IDENTITY}\nextendedKeyUsage=clientAuth\n`)
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=okfed pull route', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'extendedKeyUsage=serverAuth', '-keyout', 'route.key', '-out', 'route.pem')
  chmodSync(`${D}/keycloak.key`, 0o644)
}

// --- Keycloak realm: the Console's confidential client and a public kubelogin client for the Kubernetes API.
const realm = (consoleOrigin) => ({
  realm: REALM, enabled: true, sslRequired: 'external', accessTokenLifespan: 120,
  // Lab only: one TOTP code may serve several logins in its window (replay refusal is an ADR-046 M2 check, not in scope here).
  otpPolicyType: 'totp', otpPolicyAlgorithm: 'HmacSHA1', otpPolicyDigits: 6, otpPolicyPeriod: 30, otpPolicyCodeReusable: true,
  groups: [{ name: 'lab-developers' }],
  clientScopes: [{ name: 'groups', protocol: 'openid-connect', attributes: { 'include.in.token.scope': 'true' },
    protocolMappers: [{ name: 'groups', protocol: 'openid-connect', protocolMapper: 'oidc-group-membership-mapper',
      config: { 'claim.name': 'groups', 'full.path': 'false', 'id.token.claim': 'true', 'access.token.claim': 'true' } }] }],
  clients: [
    { clientId: 'ok-console-lab', publicClient: false, secret: pw.client, standardFlowEnabled: true, directAccessGrantsEnabled: false,
      redirectUris: [`${consoleOrigin}/api/console/v0/auth/oidc/callback`], webOrigins: [consoleOrigin], attributes: { 'pkce.code.challenge.method': 'S256' } },
    { clientId: 'ok-kubernetes-lab', publicClient: true, standardFlowEnabled: true, directAccessGrantsEnabled: false,
      redirectUris: ['http://127.0.0.1:8000'], attributes: { 'pkce.code.challenge.method': 'S256' }, defaultClientScopes: ['groups', 'basic', 'profile'] },
  ],
  users: [['alice', ['/lab-developers']], ['bob', []], ['carol', ['/lab-developers']], ['dave', ['/lab-developers']]].map(([name, groups]) => ({
    id: users[name], username: `dev-${name}`, enabled: true, email: `${name}@example.invalid`, emailVerified: true, firstName: name, lastName: 'Lab',
    groups, credentials: [{ type: 'password', value: pw[name], temporary: false }, ...(seeds[name] ? [{ type: 'otp', userLabel: 'lab', secretData: JSON.stringify({ value: seeds[name] }),
      credentialData: JSON.stringify({ subType: 'totp', digits: 6, period: 30, algorithm: 'HmacSHA1', counter: 0, secretEncoding: 'BASE32' }) }] : [])] })),
})

// Every child runs in its own process group (detached). Its group is never dropped on the leader's exit, so cleanup
// reaches every descendant still in that group.
// such as kubelogin's callback listener.
const track = child => { if (child.pid) groups.add(child.pid); return child }
const startProcess = (label, command, args, env, cwd = ROOT) => {
  const logFile = `${D}/${label}.log`
  const child = track(spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }))
  child.stdout.on('data', chunk => writeFileSync(logFile, chunk, { flag: 'a', mode: 0o600 }))
  child.stderr.on('data', chunk => writeFileSync(logFile, chunk, { flag: 'a', mode: 0o600 }))
  return child
}
const failureCode = error => {
  const message = String(error?.message ?? '')
  if (/^timeout: [\w .-]+$/.test(message)) return message
  if (Array.isArray(error?.spawnargs) || typeof error?.status === 'number') return `command-failed:${String(error.command ?? error.spawnargs?.[0] ?? 'process').split('/').pop()}:${error.signal ?? `exit-${error.status}`}`
  return `error:${error?.name ?? 'Error'}`
}
const diffLists = (before, after) => ({ added: after.filter(item => !before.includes(item)), removed: before.filter(item => !after.includes(item)) })
const stopChildren = () => stopProcessGroups([...groups])

// --- kubectl with a Console-issued kubeconfig: the exec block unchanged except the two client-side deviations above.
const browserOpener = () => put('open-browser.sh', `#!/bin/sh\necho "$1" > "${D}/login-url"\n`, 0o755)
const runnable = (downloaded, name) => {
  const config = JSON.parse(downloaded)
  const exec = config.users[0].user.exec
  exec.args = [...exec.args.map(arg => arg === '--token-cache-storage=keyring' ? '--token-cache-storage=none' : arg), `--browser-command=${browserOpener()}`]
  return put(`${name}.kubeconfig`, config)
}
const kubectlAs = async (browser, kubeconfig, username, password, args) => {
  rmSync(`${D}/login-url`, { force: true })
  const child = track(spawn('kubectl', kubeconfig ? ['--kubeconfig', kubeconfig, ...args] : args, { cwd: D, env: { ...process.env }, detached: true }))
  let stdout = '', stderr = ''
  child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
  const exit = new Promise(resolve => child.on('exit', code => resolve(code)))
  try {
    await until('kubelogin browser request', () => existsSync(`${D}/login-url`) || child.exitCode !== null, 30_000, 250)
    if (existsSync(`${D}/login-url`)) {
      const context = await browser.newContext({ ignoreHTTPSErrors: true })
      try {
        const page = await context.newPage()
        await page.goto(readFileSync(`${D}/login-url`, 'utf8').trim())
        await keycloakLogin(page, username, password)
        await page.waitForURL(/127\.0\.0\.1:8000/, { timeout: 20_000 }).catch(() => {})
      } finally { await context.close().catch(() => {}) }
    }
  } catch (error) {
    // The browser step failed: stop kubectl/kubelogin (and its callback listener) before rethrowing.
    await stopProcessGroups([child.pid]); throw error
  }
  // Bounded: kubectl that does not exit within 240 s is stopped and reported as a timeout. The bound exceeds kubelogin's
  // own 180 s authentication timeout: after a 401, kubectl re-runs the plugin, which waits that long for a second login.
  const code = await Promise.race([exit, sleep(Math.min(240_000, left())).then(() => 'timeout')])
  if (code === 'timeout') await stopProcessGroups([child.pid])
  return { code, stdout: stdout.trim(), stderr: stderr.trim().split('\n').filter(line => !/memcache\.go/.test(line)).slice(-2).join(' | ') }
}

// --- The Console journey in a browser: Keycloak sign-in, cluster address, Access tab, Federated OIDC download.
// Console sign-in through Keycloak only (no cluster navigation).
const consoleSignIn = async (browser, origin, username, password) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await page.goto(`${origin}/`)
  await page.getByRole('button', { name: /Continue with OpenKubes Identity/ }).click()
  await page.getByRole('button', { name: /Continue to identity provider/ }).click()
  await keycloakLogin(page, username, password)
  const signedIn = await page.getByRole('button', { name: /^Sign out of / }).waitFor({ timeout: 20_000 }).then(() => true, () => false)
  return { signedIn, page, context }
}
const consoleDownload = async (browser, origin, username, password, shots, method = 'Federated OIDC access') => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true, viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  try {
    await page.goto(`${origin}/`)
    await page.getByRole('button', { name: /Continue with OpenKubes Identity/ }).click()
    await page.getByRole('button', { name: /Continue to identity provider/ }).click()
    await keycloakLogin(page, username, password)
    const signedIn = await page.getByRole('button', { name: /^Sign out of / }).waitFor({ timeout: 20_000 }).then(() => true, () => false)
    if (!signedIn) {
      if (shots) await page.screenshot({ path: `${shots}-denied.png` })
      return { signedIn: false, text: (await page.locator('main, body').first().innerText()).slice(0, 200) }
    }
    await page.evaluate(hash => { location.hash = hash }, `#/clusters/cluster-${CLUSTER}`)
    await page.getByRole('button', { name: 'Get kubeconfig' }).click({ timeout: 30_000 })
    const federated = page.getByRole('region', { name: method })
    await federated.getByRole('button', { name: 'Download kubeconfig' }).waitFor({ timeout: 30_000 })
    await page.getByRole('region', { name: 'Native Kubernetes access' }).locator('.cluster-access-status').filter({ hasNotText: 'Checking' }).waitFor({ timeout: 30_000 })
    const states = {}
    for (const region of ['Native Kubernetes access', 'Local Gateway access', 'Federated OIDC access']) {
      states[region] = (await page.getByRole('region', { name: region }).locator('.cluster-access-status').innerText()).trim()
    }
    if (shots) await page.screenshot({ path: `${shots}-access.png`, fullPage: true })
    const [download] = await Promise.all([page.waitForEvent('download'), federated.getByRole('button', { name: 'Download kubeconfig' }).click()])
    const file = `${D}/${username}-${method.split(' ')[0].toLowerCase()}-download.kubeconfig`
    await download.saveAs(file)
    return { signedIn: true, states, file, filename: download.suggestedFilename(), page, context }
  } catch (error) {
    if (shots) await page.screenshot({ path: `${shots}-error.png` }).catch(() => {})
    throw error
  }
}

let baseline, cleaning
// An interrupted run still stops its processes and removes its containers and cluster before exiting.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { out.error = `interrupted by ${signal}`; log('ERROR', out.error); cleanup() })
try {
  baseline = { kind: sh('kind', ['get', 'clusters']).split('\n').filter(Boolean).sort(), containers: sh('docker', ['ps', '-a', '--format', '{{.Names}}']).split('\n').sort() }
  // Failure-path probe (LAB_FAILURE_PROBE=true): a child carrying the synthetic secret canary in its arguments and stderr
  // fails before anything is created; the evidence must hold only a safe failure code and never the canary.
  if (process.env.LAB_FAILURE_PROBE === 'true') {
    out.probe = true
    // The leader exits first and leaves a descendant (carrying the canary) in its group: cleanup must still stop it.
    startProcess('probe', 'sh', ['-c', 'sh -c "sleep 60; :" probe-descendant "$1" & exit 0', 'probe-leader', pw.canary], { PATH: process.env.PATH })
    await sleep(500)
    sh('sh', ['-c', 'echo "probe failure $1" >&2; exit 3', 'probe', pw.canary])
  }
  const ports = { keycloak: await freePort(), postgres: await freePort(), bff: await freePort(), console: await freePort(), primary: await freePort(), route: await freePort() }
  const issuer = `https://localhost:${ports.keycloak}/realms/${REALM}`
  // With enrollment configured the BFF serves HTTPS itself, as okdev and Shared DEV do.
  const origin = `https://localhost:${ports.bff}`
  log('dir', D, 'ports', JSON.stringify(ports))
  tls()

  // Keycloak: frontend URLs on localhost (browser, kubelogin, BFF), backchannel URLs follow the caller's host, so the kind
  // API server can discover the same issuer through host.docker.internal.
  put('realm.json', realm(origin), 0o644)
  sh('docker', ['run', '-d', '--rm', '--name', names.keycloak, '-p', `127.0.0.1:${ports.keycloak}:8443`,
    '-v', `${D}/keycloak.pem:/tls/kc.pem:ro`, '-v', `${D}/keycloak.key:/tls/kc.key:ro`, '-v', `${D}/realm.json:/opt/keycloak/data/import/realm.json:ro`,
    '--env-file', put('keycloak.env', `KC_BOOTSTRAP_ADMIN_USERNAME=admin\nKC_BOOTSTRAP_ADMIN_PASSWORD=${pw.admin}\n`), '-e', `KC_HOSTNAME=https://localhost:${ports.keycloak}`,
    '-e', 'KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true', '-e', 'KC_HTTPS_CERTIFICATE_FILE=/tls/kc.pem', '-e', 'KC_HTTPS_CERTIFICATE_KEY_FILE=/tls/kc.key',
    KEYCLOAK, 'start-dev', '--import-realm'])
  sh('docker', ['run', '-d', '--rm', '--name', names.postgres, '-p', `127.0.0.1:${ports.postgres}:5432`, '--env-file', put('postgres.env', `POSTGRES_PASSWORD=${pw.pg}\n`), '-e', 'POSTGRES_DB=ok_console', POSTGRES])

  // kind: the ADR-046 pilot AuthenticationConfiguration shape (azp rule, oidc: prefixes, reserved-name rules).
  const ca = pem('ca.pem')
  put('auth.yaml', `apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
- issuer:
    url: ${issuer}
    discoveryURL: https://host.docker.internal:${ports.keycloak}/realms/${REALM}/.well-known/openid-configuration
    audiences: [ok-kubernetes-lab]
    audienceMatchPolicy: MatchAny
    certificateAuthority: |
${ca.trim().split('\n').map(line => `      ${line}`).join('\n')}
  claimValidationRules:
  # ADR-046: MFA enforced by the API server, a signed amr list containing otp.
  - expression: "has(claims.amr) && type(claims.amr) == list && dyn(claims.amr).exists(m, type(m) == string && m == 'otp')"
    message: "MFA required: signed amr must contain otp"
  - expression: "claims.azp == 'ok-kubernetes-lab'"
    message: "authorized party must be ok-kubernetes-lab"
  claimMappings:
    username: { claim: sub, prefix: "oidc:" }
    groups:   { claim: groups, prefix: "oidc:" }
  userValidationRules:
  - expression: "!user.username.startsWith('system:')"
    message: reserved username
  - expression: "user.groups.all(g, !g.startsWith('system:'))"
    message: reserved group
`, 0o644)
  put('kind.yaml', `kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
- role: control-plane
  extraMounts:
  - hostPath: ${D}/auth.yaml
    containerPath: /etc/kubernetes/okfed/auth.yaml
    readOnly: true
  kubeadmConfigPatches:
  - |
    kind: ClusterConfiguration
    apiServer:
      extraArgs:
        authentication-config: /etc/kubernetes/okfed/auth.yaml
        service-account-max-token-expiration: 24h
        service-account-extend-token-expiration: "false"
      extraVolumes:
        - name: okfed
          hostPath: /etc/kubernetes/okfed
          mountPath: /etc/kubernetes/okfed
          readOnly: true
          pathType: Directory
`, 0o644)
  await until('Keycloak discovery', async () => { sh('curl', ['-sf', '--cacert', 'ca.pem', `${issuer}/.well-known/openid-configuration`, '-o', '/dev/null']); return true }, 240_000, 2000)
  log('keycloak ready')
  // Signed MFA for the kubelogin client only (ADR-046; mirrors the rc49 signed-MFA qualification): a copy of the browser
  // flow whose password and OTP steps carry the amr reference values, bound to ok-kubernetes-lab, plus an amr mapper.
  const kcToken = () => JSON.parse(sh('curl', ['-sf', '--cacert', 'ca.pem', '-d', 'grant_type=password', '-d', 'client_id=admin-cli', '-d', 'username=admin',
    '--data-urlencode', `password@${put('kc-admin-password', pw.admin)}`, `https://localhost:${ports.keycloak}/realms/master/protocol/openid-connect/token`])).access_token
  // Bearer tokens go to curl as 0600 header files, never as arguments visible in the process list.
  const adminHeader = put('kc-admin.header', `Authorization: Bearer ${kcToken()}`)
  const kc = (method, path, body) => sh('curl', ['-sf', '--cacert', 'ca.pem', '-X', method, '-H', `@${adminHeader}`, '-H', 'Content-Type: application/json',
    ...(body ? ['-d', JSON.stringify(body)] : []), `https://localhost:${ports.keycloak}/admin/realms/${REALM}${path}`])
  const flow = 'okfed-signed-mfa'
  kc('POST', '/authentication/flows/browser/copy', { newName: flow })
  const executions = JSON.parse(kc('GET', `/authentication/flows/${flow}/executions`))
  for (const [provider, method] of [['auth-username-password-form', 'pwd'], ['auth-otp-form', 'otp']]) {
    const execution = executions.find(item => item.providerId === provider)
    kc('POST', `/authentication/executions/${execution.id}/config`, { alias: `${flow}-${method}`, config: { 'default.reference.value': method, 'default.reference.maxAge': '900' } })
  }
  const flowId = JSON.parse(kc('GET', '/authentication/flows')).find(item => item.alias === flow).id
  const [kubeClient] = JSON.parse(kc('GET', '/clients?clientId=ok-kubernetes-lab'))
  kc('PUT', `/clients/${kubeClient.id}`, { ...kubeClient, authenticationFlowBindingOverrides: { browser: flowId } })
  kc('POST', `/clients/${kubeClient.id}/protocol-mappers/models`, { name: 'signed amr', protocol: 'openid-connect', protocolMapper: 'oidc-amr-mapper',
    config: { 'id.token.claim': 'true', 'access.token.claim': 'false', 'introspection.token.claim': 'false', 'userinfo.token.claim': 'false' } })
  log('signed MFA configured for ok-kubernetes-lab')
  const admin = `${D}/admin.kubeconfig`
  // kind's control-plane start is occasionally slow on a loaded workstation: keep the node on failure, record why, retry once.
  for (let attempt = 1; ; attempt++) {
    try { sh('kind', ['create', 'cluster', '--retain', '--name', names.kind, '--image', KIND_NODE, '--config', 'kind.yaml', '--kubeconfig', admin, '--wait', '240s'], { timeout: 400_000 }); break }
    catch (error) {
      const node = `${names.kind}-control-plane`
      const diag = (script) => { try { return sh('docker', ['exec', node, 'sh', '-c', script], { timeout: 20_000 }) } catch (e) { return String(e.message).slice(0, 300) } }
      out.notes.push(`kind attempt ${attempt}: ${diag('crictl ps -a 2>&1 | tail -8')} || apiserver: ${diag("c=$(crictl ps -a --name kube-apiserver -q | head -1); [ -n \"$c\" ] && crictl logs --tail 15 $c 2>&1")} || kubelet: ${diag('journalctl -u kubelet --no-pager 2>&1 | grep -iE \"error|fail\" | tail -6')}`.slice(0, 4000))
      try { sh('kind', ['delete', 'cluster', '--name', names.kind], { timeout: 120_000 }) } catch { /* gone */ }
      if (attempt >= 2) throw error
      log('kind create failed; retrying once')
    }
  }
  const k = (...args) => sh('kubectl', ['--kubeconfig', admin, ...args])
  const apply = manifest => sh('kubectl', ['--kubeconfig', admin, 'apply', '-f', '-'], { input: JSON.stringify(manifest) })
  log('kind ready')

  // Cluster side (test-owned): RBAC for the OIDC group, the Producer's read-only observer, the observed hosting workload.
  for (const ns of ['team-a', 'team-b', HOSTING_NS]) k('create', 'namespace', ns)
  for (const name of ['access.yaml', 'admission.yaml']) sh('kubectl', ['--kubeconfig', admin, 'apply', '-f', '-'], { input: pilotFixture(name) })
  put('issuer.token', k('-n', 'openkubes-system', 'create', 'token', 'console-issuer', '--duration=1h'))
  // R1: observed workloads in alice's assigned namespace (app-a) and in an unassigned one (app-b), and the review
  // permission (B1) for the issuer in app-a only.
  for (const [ns, name] of Object.entries(INVENTORY).map(([ns, names]) => [ns, names[0]])) {
    apply({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: ns }, spec: { replicas: 1, selector: { matchLabels: { app: name } },
      template: { metadata: { labels: { app: name } }, spec: { securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
        containers: [{ name: 'pause', image: 'registry.k8s.io/pause:3.10', imagePullPolicy: 'IfNotPresent',
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }] } } } })
  }
  apply({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'console-r1-review', namespace: 'app-a' },
    rules: [{ apiGroups: ['authorization.k8s.io'], resources: ['localsubjectaccessreviews'], verbs: ['create'] }] })
  apply({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'console-r1-review', namespace: 'app-a' },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'console-r1-review' },
    subjects: [{ kind: 'ServiceAccount', name: 'console-issuer', namespace: 'openkubes-system' }] })
  const saUid = (ns, name) => k('-n', ns, 'get', 'serviceaccount', name, '-o', 'jsonpath={.metadata.uid}')
  k('-n', 'team-a', 'create', 'rolebinding', 'lab-developers-view', '--clusterrole=view', '--group=oidc:lab-developers')
  k('-n', HOSTING_NS, 'create', 'serviceaccount', 'lab-observer')
  apply({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'okfed-lab-observer' },
    rules: [{ apiGroups: [''], resources: ['nodes', 'namespaces', 'pods', 'events'], verbs: ['get', 'list'] },
      { apiGroups: ['apps'], resources: ['deployments', 'replicasets'], verbs: ['get', 'list'] }] })
  k('create', 'clusterrolebinding', 'okfed-lab-observer', '--clusterrole=okfed-lab-observer', `--serviceaccount=${HOSTING_NS}:lab-observer`)
  apply({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'openkubes-observer', namespace: HOSTING_NS },
    spec: { replicas: 1, selector: { matchLabels: { app: 'openkubes-observer' } }, template: { metadata: { labels: { app: 'openkubes-observer' } },
      spec: { containers: [{ name: 'pause', image: 'registry.k8s.io/pause:3.10', imagePullPolicy: 'IfNotPresent' }] } } } })
  put('observer.token', k('-n', HOSTING_NS, 'create', 'token', 'lab-observer', '--duration=2h'))
  const server = new URL(k('config', 'view', '--raw', '-o', 'jsonpath={.clusters[0].cluster.server}'))
  const apiCa = Buffer.from(k('config', 'view', '--raw', '-o', 'jsonpath={.clusters[0].cluster.certificate-authority-data}'), 'base64').toString('utf8')
  put('api-ca.pem', apiCa)
  put('api.json', { host: server.hostname, port: Number(server.port) })
  const clusterUid = k('get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}')
  put('ownership.json', { tenants: { 'management/catalogue': TENANT, [`hosting/${CLUSTER}`]: TENANT, 'hosting/lab-primary': TENANT } })

  // The unchanged Producer, on loopback, with mTLS.
  const producerSource = `${D}/openkubes`
  mkdirSync(producerSource, { mode: 0o700 })
  execFileSync('sh', ['-c', 'git -C "$1" archive --format=tar "$2" "$3" | tar -x -C "$4"', 'archive', OPENKUBES, OPENKUBES_COMMIT, PRODUCER_PATH, producerSource], { stdio: 'ignore', timeout: left() })
  startProcess('producer', PYTHON, [`${ROOT}scripts/federated-lab/producer.py`], { PATH: process.env.PATH, LAB_ROOT: D, LAB_PRODUCER_SOURCE: `${producerSource}/${PRODUCER_PATH}`,
    LAB_ENVIRONMENT_ID: ENVIRONMENT, LAB_CLUSTER_NAME: CLUSTER, LAB_HOSTING_NAMESPACE: HOSTING_NS, LAB_CLIENT_IDENTITY: CLIENT_IDENTITY, LAB_PRIMARY_PORT: String(ports.primary), LAB_ROUTE_PORT: String(ports.route), LAB_INVENTORY: JSON.stringify(INVENTORY), PYTHONUNBUFFERED: '1' })
  await until('Producer', () => existsSync(`${D}/producer.log`) && readFileSync(`${D}/producer.log`, 'utf8').includes('producer ready'), 30_000, 500)

  // Database: migrations, then the activated Pull enrollment the Register flow would record (test fixture).
  const psql = (sql, vars = []) => sh('docker', ['exec', '-i', names.postgres, 'psql', '-v', 'ON_ERROR_STOP=1', ...vars.flatMap(v => ['-v', v]), '-q', '-U', 'postgres', '-d', 'ok_console'], { input: sql })
  await until('PostgreSQL', () => { psql('SELECT 1'); return true }, 60_000, 1000)
  for (const file of readdirSync(`${ROOT}bff/security/postgres`).filter(name => name.endsWith('.sql')).sort()) psql(readFileSync(`${ROOT}bff/security/postgres/${file}`, 'utf8'))
  const runtimePassword = randomBytes(24).toString('hex')
  psql(okdevGrants(), [`pw=${runtimePassword}`])
  const intent = randomUUID()
  psql(`INSERT INTO ok_console.cluster_enrollments(route_id,intent_id,subject_id,authorization_revision,environment_id,tenant_id,created_at,expires_at,
    cluster_uid,server_certificate,activated_at,authentication_method,connection_method)
    VALUES('${ROUTE}','${intent}','okfed-lab','okfed-lab-revision','${ENVIRONMENT}','${TENANT}',now(),now()+interval '1 day','${clusterUid}',
    $pem$${pem('route.pem')}$pem$,now(),'OIDC','Pull')`)

  // Console configuration: one implementation, environment-specific values only.
  const enrollmentFile = put('enrollment.json', {
    chart: { archive: 'https://example.invalid/chart.tgz', image: `example.invalid/producer@sha256:${'1'.repeat(64)}`, sha256: '1'.repeat(64) },
    terminal: { clientId: 'ok-console-lab', jwks: `${issuer}/protocol/openid-connect/certs` },
    routes: [{ id: ROUTE, clusterName: CLUSTER, namespace: 'openkubes-system', expectedClusterUid: clusterUid,
      endpoint: `https://127.0.0.1:${ports.route}/api/console-observed-state/v0alpha2`, clientIdentity: CLIENT_IDENTITY,
      clientCaFile: `${D}/ca.pem`, clientCertificateFile: `${D}/client.pem`, clientKeyFile: `${D}/client.key`, ingressPeers: [], workloadInventory: INVENTORY }],
  })
  const profilesFile = put('kubeconfig-profiles.json', [{ routeId: ROUTE, clusterUid, apiServer: server.href.replace(/\/$/, ''), apiCa: apiCa.trim(),
    oidcIssuer: issuer, oidcClientId: 'ok-kubernetes-lab', oidcIssuerCa: ca.trim(),
    nativeIssuer: { enabled: true, clusterName: CLUSTER, enrollmentId: intent, serviceAccount: { name: 'console-issuer', uid: saUid('openkubes-system', 'console-issuer') },
      seedFile: `${D}/issuer.token`, lifetimeSeconds: 3600,
      accounts: [{ providerId: 'okfed-keycloak', subjectId: users.alice, serviceAccount: { name: 'dev-a', uid: saUid('openkubes-access', 'dev-a') }, namespace: 'app-a' }] } }])
  const permissions = ['platform.read', 'clusters.read', 'evidence.read']
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', NODE_EXTRA_CA_CERTS: `${D}/ca.pem`,
    OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: String(ports.bff), OK_CONSOLE_ORIGIN: origin,
    OK_CONSOLE_LOCAL_TLS_CERT_FILE: `${D}/console.pem`, OK_CONSOLE_LOCAL_TLS_KEY_FILE: `${D}/console.key`, OK_CONSOLE_LOCAL_TLS_CA_FILE: `${D}/ca.pem`,
    OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_OBSERVED_STATE_URL: `https://127.0.0.1:${ports.primary}/api/console-observed-state/v0alpha2`,
    OK_CONSOLE_OBSERVED_STATE_CA_FILE: `${D}/ca.pem`, OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: `${D}/client.pem`, OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: `${D}/client.key`,
    OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: clusterUid,
    OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_ENVIRONMENT_ID: ENVIRONMENT, OK_CONSOLE_TENANT_ID: TENANT,
    OK_CONSOLE_SESSION_EPOCH: `okfed-${id}`, OK_CONSOLE_AUTHORIZATION_REVISION: 'okfed-lab-revision',
    OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'okfed', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: put('keys.json', { okfed: randomBytes(32).toString('base64') }),
    OK_CONSOLE_POSTGRES_URL_FILE: put('postgres-url', `postgres://okdev_runtime:${runtimePassword}@127.0.0.1:${ports.postgres}/ok_console`),
    OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true', OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled',
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: put('pepper', randomBytes(32).toString('base64')),
    OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'okfed-keycloak', OK_CONSOLE_OIDC_ISSUER: issuer,
    OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console-lab', OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: put('oidc-secret', pw.client),
    OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: put('subjects.json', { version: 'v1', subjects: ['alice', 'bob'].map(name => ({ providerSubject: users[name],
      identityId: `${name}-id`, displayName: `Dev ${name}`, assurance: ['Federated'], tenantIds: [TENANT], permissions })) }),
    OK_CONSOLE_ENROLLMENT_FILE: enrollmentFile, OK_CONSOLE_KUBECONFIG_PROFILES_FILE: profilesFile,
  }
  // The Console runs from a run-owned copy of the committed HEAD: its dist/ is built inside the run directory, so the
  // checkout's own dist/ (which a running local Console may serve) is never written or deleted.
  const app = `${D}/console`
  mkdirSync(app, { mode: 0o700 })
  execFileSync('sh', ['-c', 'git -C "$1" archive --format=tar HEAD | tar -x -C "$2"', 'archive', ROOT, app], { stdio: 'ignore', timeout: left() })
  execFileSync('ln', ['-s', `${ROOT}node_modules`, `${app}/node_modules`])
  out.consoleCommit = sh('git', ['-C', ROOT, 'rev-parse', 'HEAD'])
  execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', `${app}/dist`], { cwd: app, stdio: 'ignore', timeout: left(),
    env: { ...process.env, VITE_CONSOLE_DATA_MODE: 'bff', VITE_CONSOLE_AUTH_MODE: 'oidc' } })
  startProcess('bff', process.execPath, ['bff/server.mjs'], env, app)
  await until('BFF readiness', () => new Promise(resolve => https.get({ host: '127.0.0.1', port: ports.bff, path: '/health/ready', ca: pem('ca.pem'), servername: 'localhost' },
    response => { response.resume(); resolve(response.statusCode === 204) }).on('error', () => resolve(false))), 90_000, 500)
  log('console ready', origin)

  const browser = await chromium.launch()
  try {
    const shots = evidence ? `${evidence}/screenshots` : undefined
    if (shots) mkdirSync(shots, { recursive: true, mode: 0o700 })
    // 1. Mapped, authorized developer: Console → Access tab → Federated OIDC kubeconfig.
    const alice = await consoleDownload(browser, origin, 'dev-alice', pw.alice, shots && `${shots}/alice`)
    check('console.signIn.alice', alice.signedIn)
    check('console.access.states', alice.states?.['Federated OIDC access']?.startsWith('Available') &&
      alice.states?.['Native Kubernetes access'] === 'Available. Each kubeconfig expires after 1 h.' &&
      alice.states?.['Local Gateway access'] === 'For Local accounts only.', alice.states)
    const downloaded = readFileSync(alice.file, 'utf8')
    const config = JSON.parse(downloaded)
    const args = config.users[0].user.exec.args
    check('kubeconfig.contract', alice.filename === `${CLUSTER}.kubeconfig` && !['token', 'client-key-data', 'client-certificate-data', 'password', 'username'].some(key => key in config.users[0].user) &&
      !args.some(arg => /secret|password|--oidc-client-secret/i.test(arg)) &&
      args.includes(`--oidc-issuer-url=${issuer}`) && args.includes('--oidc-client-id=ok-kubernetes-lab') && args.includes('--grant-type=authcode') &&
      args.includes('--oidc-pkce-method=S256') && args.includes('--listen-address=127.0.0.1:8000') && args.includes('--token-cache-storage=keyring') &&
      args.includes(`--certificate-authority-data=${Buffer.from(ca.trim()).toString('base64')}`) && config.clusters[0].cluster.server === server.href.replace(/\/$/, ''),
      { filename: alice.filename, args: args.filter(arg => !arg.startsWith('--certificate-authority-data')) })
    await alice.context.close()
    const aliceConfig = runnable(downloaded, 'alice')
    // 2. kubectl + kubelogin against the disposable API server, as the federated identity.
    const whoami = await kubectlAs(browser, aliceConfig, 'dev-alice', pw.alice, ['auth', 'whoami', '-o', 'jsonpath={.status.userInfo.username} {.status.userInfo.groups}'])
    check('kubernetes.whoami.alice', whoami.code === 0 && whoami.stdout.startsWith(`oidc:${users.alice} `) && whoami.stdout.includes('oidc:lab-developers') && !whoami.stdout.includes('@'), whoami.stdout || whoami.stderr)
    const allowed = await kubectlAs(browser, aliceConfig, 'dev-alice', pw.alice, ['-n', 'team-a', 'get', 'pods'])
    check('kubernetes.rbac.allowedNamespace', allowed.code === 0, allowed.stderr)
    const denied = await kubectlAs(browser, aliceConfig, 'dev-alice', pw.alice, ['-n', 'team-b', 'get', 'pods'])
    check('kubernetes.rbac.otherNamespaceForbidden', denied.code !== 0 && /Forbidden/.test(denied.stderr), denied.stderr)
    const clusterScope = await kubectlAs(browser, aliceConfig, 'dev-alice', pw.alice, ['get', 'nodes'])
    check('kubernetes.rbac.clusterScopeForbidden', clusterScope.code !== 0 && /Forbidden/.test(clusterScope.stderr), clusterScope.stderr)
    // 3. Console-mapped but without Kubernetes RBAC: the kubeconfig is issued, Kubernetes denies.
    // bob has a Console mapping but no assignment: under R1 he sees no cluster. The issuance endpoints keep their own
    // contracts (the OIDC kubeconfig carries no credential; native issuance stays NOT_PROVISIONED for him).
    const bob = await consoleSignIn(browser, origin, 'dev-bob', pw.bob)
    check('console.signIn.bob', bob.signedIn)
    const api = path => bob.page.request.get(`${origin}/api/console/v0${path}`)
    const bobClusters = await (await api('/clusters')).json().catch(() => ({}))
    check('r1.unassignedSubjectSeesNoCluster', Array.isArray(bobClusters.data?.items) && bobClusters.data.items.length === 0, bobClusters.data?.items)
    check('r1.unassignedClusterDetailNotFound', (await api(`/clusters/cluster-${CLUSTER}`)).status() === 404)
    const bobNative = await api(`/clusters/cluster-${CLUSTER}/native-kubeconfig-availability`)
    const bobNativeBody = await bobNative.json().catch(() => ({}))
    check('native.notProvisioned.unmappedSubject', JSON.stringify(bobNativeBody).includes('NOT_PROVISIONED'), { status: bobNative.status(), body: bobNativeBody })
    const bobKubeconfig = await api(`/clusters/cluster-${CLUSTER}/kubeconfig`)
    const bobFile = put('bob-federated.kubeconfig', await bobKubeconfig.text())
    await bob.context.close()
    const bobResult = await kubectlAs(browser, runnable(readFileSync(bobFile, 'utf8'), 'bob'), 'dev-bob', pw.bob, ['-n', 'team-a', 'get', 'pods'])
    check('kubernetes.rbac.unboundIdentityForbidden', bobResult.code !== 0 && /Forbidden/.test(bobResult.stderr), bobResult.stderr)
    // Native Kubernetes access (ADR-046 two-role): a Secret-bound ServiceAccount token for the account mapped to alice.
    {
      const session = await consoleDownload(browser, origin, 'dev-alice', pw.alice, undefined, 'Native Kubernetes access')
      const nativeFile = put('alice-native.kubeconfig', readFileSync(session.file, 'utf8'))
      const native = JSON.parse(readFileSync(nativeFile, 'utf8'))
      const kctl = (...args) => { try { return { code: 0, out: sh('kubectl', ['--kubeconfig', nativeFile, ...args], { timeout: 30_000 }) } } catch (error) { return { code: 1, out: String(error.stderr ?? error.message).split('\n').filter(Boolean).slice(-1)[0] } } }
      check('native.kubeconfig.plain', !native.users[0].user.exec && typeof native.users[0].user.token === 'string' && native.clusters[0].cluster.server === server.href.replace(/\/$/, ''))
      const nwho = kctl('auth', 'whoami', '-o', 'jsonpath={.status.userInfo.username}')
      check('native.whoami.mappedServiceAccount', nwho.code === 0 && nwho.out === 'system:serviceaccount:openkubes-access:dev-a', nwho.out)
      // R1 over the real BFF: alice (no inventory.all) sees inventory rows only where her mapping assigns the namespace
      // AND Kubernetes (LocalSubjectAccessReview for dev-a) allows it; removing the review permission withholds the rows.
      const inventoryNamespaces = async () => {
        const response = await session.page.request.get(`${origin}/api/console/v0/overview?workloadClusterId=cluster-${CLUSTER}`, { headers: { 'x-openkubes-workload-inventory': 'v1' } })
        const body = await response.json().catch(() => ({}))
        return { status: response.status(), namespaces: [...new Set((body.data?.workloadInventory?.deployments ?? []).map(item => item.namespace))].sort() }
      }
      let r1 = { namespaces: [] }
      await until('R1 verified inventory rows', async () => { r1 = await inventoryNamespaces(); return r1.namespaces.length > 0 }, 90_000, 3000).catch(() => {})
      check('r1.assignedVerifiedRowsOnly', JSON.stringify(r1.namespaces) === '["app-a"]', r1)
      k('-n', 'app-a', 'delete', 'rolebinding', 'console-r1-review')
      let withheld = { namespaces: ['pending'] }
      await until('R1 rows withheld after review permission removal', async () => { withheld = await inventoryNamespaces(); return withheld.namespaces.length === 0 }, 75_000, 5000).catch(() => {})
      check('r1.reviewPermissionRemovedRowsWithheld', withheld.status === 200 && withheld.namespaces.length === 0, withheld)
      check('native.rbac.ownNamespace', kctl('-n', 'app-a', 'get', 'pods').code === 0)
      const nb = kctl('-n', 'app-b', 'get', 'pods')
      check('native.rbac.siblingNamespaceForbidden', nb.code !== 0 && /Forbidden/.test(nb.out), nb.out)
      const na = kctl('-n', 'openkubes-access', 'get', 'secrets')
      check('native.rbac.accessNamespaceForbidden', na.code !== 0 && /Forbidden/.test(na.out), na.out)
      // Revoke: queued (202), anchor deleted by UID, Kubernetes then rejects the token.
      const region = session.page.getByRole('region', { name: 'Native Kubernetes access' })
      await region.getByRole('button', { name: 'Revoke kubeconfigs' }).click()
      await region.getByText(/Revocation of all your kubeconfigs for this cluster was requested/).waitFor({ timeout: 20_000 })
      let revokedAt
      await until('native token rejected after revocation', () => { const r = kctl('auth', 'whoami'); if (r.code !== 0 && /Unauthorized|must be logged in/i.test(r.out)) { revokedAt = Date.now(); return true } return false }, 120_000, 2000).catch(() => {})
      check('native.revocation.tokenRejected', Boolean(revokedAt))
      const listed = await session.page.request.get(`${origin}/api/console/v0/clusters/cluster-${CLUSTER}/native-kubeconfig-credentials`)
      const states = (await listed.json().catch(() => ({}))).credentials?.map(item => item.state) ?? []
      await until('native credential confirmed Revoked', async () => {
        const again = await session.page.request.get(`${origin}/api/console/v0/clusters/cluster-${CLUSTER}/native-kubeconfig-credentials`)
        const list = (await again.json().catch(() => ({}))).credentials ?? []
        return list.length > 0 && list.every(item => item.state === 'Revoked')
      }, 90_000, 3000).then(() => check('native.revocation.confirmedRevoked', true, states), () => check('native.revocation.confirmedRevoked', false, states))
      await session.context.close()
    }
    // 4. A Keycloak user without a Console mapping gets no Console session and therefore no kubeconfig.
    const carol = await consoleDownload(browser, origin, 'dev-carol', pw.carol, shots && `${shots}/carol`)
    check('console.unmappedIdentityDenied', carol.signedIn === false, carol.text)
    // 5. Invalid-token control only: a garbage bearer is rejected. This is not a correctly signed wrong-aud/azp test;
    //    audience and azp parity are qualified separately.
    const foreign = sh('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--cacert', 'api-ca.pem', '-H', 'Authorization: Bearer not-a-valid-token', `${server.href}api`])
    check('kubernetes.invalidTokenUnauthorized', foreign === '401', foreign)
    // 6. Expiry and re-authentication: a raw ID token works until its exp (realm lifespan 120 s), then 401; kubelogin re-authenticates.
    rmSync(`${D}/login-url`, { force: true })
    const tokenRun = await kubectlAs(browser, undefined, 'dev-alice', pw.alice, JSON.parse(readFileSync(aliceConfig, 'utf8')).users[0].user.exec.args)
    const idToken = JSON.parse(tokenRun.stdout || '{}').status?.token
    const claims = idToken ? JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) : {}
    const whoamiWith = () => sh('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--cacert', 'api-ca.pem', '-H', `@${put('id-token.header', `Authorization: Bearer ${idToken}`)}`,
      '-X', 'POST', '-H', 'Content-Type: application/json', '-d', '{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview"}', `${server.href}apis/authentication.k8s.io/v1/selfsubjectreviews`])
    const before = idToken ? whoamiWith() : 'no-token'
    check('token.validBeforeExpiry', before === '201', { before, lifetime: claims.exp && claims.iat ? claims.exp - claims.iat : undefined, aud: claims.aud, azp: claims.azp, amr: claims.amr })
    check('token.signedAmrContainsOtp', Array.isArray(claims.amr) && claims.amr.includes('otp') && claims.amr.includes('pwd'), claims.amr)
    // A lab-developers member without OTP gets a token with amr [pwd]: the API server rejects it (ADR-046 MFA rule).
    const daveRun = await kubectlAs(browser, aliceConfig, 'dev-dave', pw.dave, ['-n', 'team-a', 'get', 'pods'])
    check('kubernetes.mfaRequired.passwordOnlyUnauthorized', daveRun.code !== 0 && /Unauthorized|must be logged in/i.test(daveRun.stderr), daveRun.stderr)
    if (idToken) {
      const wait = Math.max(0, claims.exp * 1000 - Date.now()) + 5000
      log(`waiting ${Math.round(wait / 1000)} s for token expiry`)
      await sleep(Math.min(wait, left() - 60_000))
      const after = whoamiWith()
      check('token.rejectedAfterExpiry', after === '401', after)
      const again = await kubectlAs(browser, aliceConfig, 'dev-alice', pw.alice, ['auth', 'whoami', '-o', 'jsonpath={.status.userInfo.username}'])
      check('token.reauthenticationAfterExpiry', again.code === 0 && again.stdout === `oidc:${users.alice}`, again.stdout || again.stderr)
    }
  } finally {
    await browser.close()
  }
} catch (error) {
  // Safe failure codes only: raw command lines, child output and log excerpts can carry credentials.
  out.error = failureCode(error)
  log('ERROR', out.error)
} finally {
  await cleanup()
}

// Idempotent: a signal during the regular cleanup awaits the same run instead of starting a second one.
function cleanup() { return (cleaning ??= runCleanup()) }
async function runCleanup() {
  // Every step is independent and bounded: a failing step (for example the baseline readback) never skips the others.
  let survivors = ['unknown']
  try { survivors = await stopChildren() } catch { /* reported below */ }
  try { sh('kind', ['delete', 'cluster', '--name', names.kind], { timeout: 120_000 }) } catch { /* not created */ }
  for (const name of [names.keycloak, names.postgres]) { try { sh('docker', ['rm', '-f', name], { timeout: 60_000 }) } catch { /* not created */ } }
  let after
  try { after = { kind: sh('kind', ['get', 'clusters'], { timeout: 30_000 }).split('\n').filter(Boolean).sort(), containers: sh('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeout: 30_000 }).split('\n').sort() } }
  catch { out.notes.push('baseline readback failed: leftovers unknown') }
  out.processesRestored = survivors.length === 0 && await portFree(8000)
  if (!out.processesRestored) out.notes.push(`processes: ${survivors.length} process group(s) survived; port 8000 ${await portFree(8000) ? 'free' : 'in use'}`)
  // Restored = nothing this run created survives. Changes by other workstreams during the run are reported, not failed.
  const own = [names.kind, `${names.kind}-control-plane`, names.keycloak, names.postgres]
  const leftovers = after ? [...after.kind, ...after.containers].filter(name => own.includes(name)) : own
  const foreign = baseline && after ? { kind: diffLists(baseline.kind, after.kind), containers: diffLists(baseline.containers, after.containers) } : undefined
  if (foreign && (foreign.kind.added.length || foreign.kind.removed.length || foreign.containers.added.length || foreign.containers.removed.length)) {
    out.notes.push(`foreign changes during the run (not created by this run): ${JSON.stringify(foreign)}`)
  }
  if (after && leftovers.length) out.notes.push(`leftovers of this run: ${leftovers.join(', ')}`)
  out.baselineRestored = Boolean(baseline) && leftovers.length === 0 && out.processesRestored
  try { rmSync(D, { recursive: true, force: true }) } catch { out.notes.push('run directory removal failed') }
  out.finishedAt = new Date().toISOString()
  out.error = redact(out.error); out.notes = redact(out.notes)
  out.pass = !out.error && Object.values(out.checks).length > 0 && Object.values(out.checks).every(item => item.pass) && out.baselineRestored
  if (evidence) { mkdirSync(evidence, { recursive: true, mode: 0o700 }); writeFileSync(`${evidence}/result.json`, JSON.stringify(out, null, 1), { mode: 0o600 }) }
  console.log(JSON.stringify({ pass: out.pass, error: out.error, baselineRestored: out.baselineRestored, checks: Object.fromEntries(Object.entries(out.checks).map(([key, value]) => [key, value.pass])), notes: out.notes }, null, 1))
  process.exit(out.pass ? 0 : 1)
}
