import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

// Generate only disposable lab credentials. No credential values go to stdout or argv.
const directory = process.argv[2]
if (!directory || !isAbsolute(directory) || process.argv.length !== 3) throw new Error('Specify a private lab material directory')
process.umask(0o077)
mkdirSync(directory, { mode: 0o700 })
const put = (name, value) => writeFileSync(`${directory}/${name}`, value, { flag: 'wx', mode: 0o600 })
const key = () => randomBytes(32).toString('base64')
const openssl = (...args) => execFileSync('openssl', args, { cwd: directory, timeout: 15_000, stdio: 'ignore' })
const request = (name) => ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj',
  `/CN=OK AI lab ${name}`, '-keyout', `${name}.key`]
const leaf = (usage, san) =>
  `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=${usage}\nsubjectAltName=${san}\n`

openssl(...request('ca'), '-x509', '-days', '30', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
  '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-addext', 'subjectKeyIdentifier=hash', '-out', 'ca.crt')
put('web.ext', leaf('serverAuth', 'IP:127.0.0.1'))
openssl(...request('web'), '-out', 'web.csr')
openssl('x509', '-req', '-in', 'web.csr', '-signkey', 'web.key', '-days', '30', '-extfile', 'web.ext', '-out', 'web.crt')

for (const [name, usage, san] of [
  ['observer', 'serverAuth', 'DNS:okai-observer.openkubes-console.svc'],
  ['client', 'clientAuth', 'URI:spiffe://okai-integration/console'],
  ['db', 'serverAuth', 'DNS:okai-postgres.openkubes-console.svc'],
]) {
  put(`${name}.ext`, leaf(usage, san) + 'authorityKeyIdentifier=keyid:always\nsubjectKeyIdentifier=hash\n')
  openssl(...request(name), '-out', `${name}.csr`)
  openssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '30', '-extfile', `${name}.ext`, '-out', `${name}.crt`)
}
const username = 'lab-reader'
const password = randomBytes(24).toString('hex')
const salt = randomBytes(16)
const verifier = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 67108864 })
put('login.json', JSON.stringify({ username, password }))
put('accounts.json', JSON.stringify({ version: 'v1', accounts: [{
  username, enabled: true, salt: salt.toString('base64'), verifier: verifier.toString('base64'),
  identityId: randomUUID(), displayName: 'Kind Lab Reader', environmentId: 'okai-integration',
  tenantIds: ['okai-lab'], permissions: ['platform.read', 'clusters.read', 'evidence.read'],
}] }))
put('pepper', key())
put('keys.json', JSON.stringify({ lab: key() }))
const databasePassword = randomBytes(24).toString('hex')
put('postgres-admin', randomBytes(24).toString('hex'))
put('postgres-app', databasePassword)
put('postgres.url', `postgresql://okai_app:${databasePassword}@okai-postgres.openkubes-console.svc:5432/okai_lab`)
