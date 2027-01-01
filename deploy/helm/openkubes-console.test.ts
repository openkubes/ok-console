// @vitest-environment node
// Renders deploy/helm/openkubes-console with both PostgreSQL modes and checks its security properties.

import { execFileSync, spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { checkInternalTls, expectedNames } from '../../bff/internalTls.mjs'

afterEach(() => setImmediate())

const chart = fileURLToPath(new URL('./openkubes-console', import.meta.url))
const okdev = fileURLToPath(new URL('../../scripts/dev/okdev.sh', import.meta.url))
// Offline only: helm must never reach a cluster from this test, whatever KUBECONFIG the shell exports.
const helmEnv = { ...process.env, KUBECONFIG: '/dev/null', HELM_KUBECONTEXT: '' }
const helmAvailable = spawnSync('helm', ['version', '--short'], { env: helmEnv }).status === 0
// CI images ship helm; a missing helm there is a failure, not a skip.
if (!helmAvailable && process.env.CI) throw new Error('helm is required to test the Console chart')

// Rendered Kubernetes objects are untyped YAML.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type K8s = any
type Doc = { kind: string; metadata: { name: string; annotations?: Record<string, string> }; [key: string]: K8s }
const render = (values: string[], sets: string[] = []): Doc[] => {
  const output = execFileSync('helm', ['template', 'qa', chart, '--namespace', 'okc',
    ...values.flatMap((file) => ['-f', `${chart}/ci/${file}`]), ...sets.flatMap((set) => ['--set', set])], { encoding: 'utf8', env: helmEnv })
  return (yaml.loadAll(output) as Doc[]).filter(Boolean)
}
const renderFails = (values: string[], sets: string[] = []) => {
  const result = spawnSync('helm', ['template', 'qa', chart, ...values.flatMap((file) => ['-f', `${chart}/ci/${file}`]),
    ...sets.flatMap((set) => ['--set', set])], { encoding: 'utf8', env: helmEnv })
  expect(result.status).not.toBe(0)
  return result.stderr
}
const byKind = (docs: Doc[], kind: string) => docs.filter((doc) => doc.kind === kind)
const one = (docs: Doc[], kind: string, name: string) => {
  const doc = docs.find((item) => item.kind === kind && item.metadata.name === name)
  expect(doc, `${kind}/${name}`).toBeDefined()
  return doc as Doc
}
// The Console's own workloads. The bundled observer (Producer dependency) has its own contract tests in openkubes; it
// needs its service-account token to read the cluster.
const pods = (docs: Doc[]) => docs.filter((doc) => ['Deployment', 'StatefulSet', 'Job'].includes(doc.kind) && doc.metadata.name !== 'ok-console-observer')
  .map((doc) => ({ name: `${doc.kind}/${doc.metadata.name}`, spec: doc.spec.template.spec, labels: doc.spec.template.metadata.labels }))
const containers = (spec: K8s) => [...(spec.initContainers ?? []), ...spec.containers]

const observerImage = `observer.image=registry.example.test/observed-state-producer@sha256:${'b'.repeat(64)}`
const secretData = (docs: Doc[], name: string) => Object.fromEntries(Object.entries(one(docs, 'Secret', name).data as Record<string, string>)
  .map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')]))

const migrateContainer = (docs: Doc[]) => one(docs, 'Deployment', 'qa-console').spec.template.spec.initContainers
  .find((container: K8s) => container.name === 'migrate')
const H = '0'.repeat(64)
const GOLDEN_PKI_INPUTS = 'e6ee96fbb7b6dfb2f027aec13074e0c207a16a07676b1994feb7bc85fb1f5afb'
const registration = ['observer.enabled=false', 'producer.enabled=true', 'producer.clientTlsSecret=console-producer-client', 'console.environmentId=lab',
  'registration.enabled=true', 'registration.producerChart.archive=https://charts.example.test/producer-0.8.0.tgz',
  `registration.producerChart.sha256=${H}`, `registration.producerChart.image=registry.example.test/producer@sha256:${H}`,
  'registration.outbound.url=https://receiver.example.test:30789/api/cluster-connection/v0alpha1/observations']

const modes = { bundled: ['bundled-values.yaml'], external: ['external-values.yaml'] }

// Each case runs several helm renders; the default 5 s is too tight on a loaded CI runner.
describe.skipIf(!helmAvailable)('openkubes-console Helm chart', { timeout: 30_000 }, () => {
  it('prevents OKAI profile overrides, insecure transport and external observation switches', () => {
    const target = ['okai.enabled=true', 'observer.enabled=false', 'producer.enabled=true', 'console.environmentId=lab',
      'producer.clientTlsSecret=observation', 'producer.clusterUid=233d1630-f3a2-4c8e-b5a3-4fbc80aee266',
      'okai.namespace=lab', 'okai.namespaceUid=737f5a46-ab76-42d7-ae10-da89aa88c425', 'okai.deployment=sample',
      'okai.deploymentUid=b2b78a13-8c8f-43d6-a8f7-b89021120b09', 'okai.profiles[0].model=test']
    expect(renderFails(modes.bundled, ['console.extraEnv[0].name=OK_CONSOLE_OKAI_PROFILES'])).toMatch(/console.extraEnv/)
    const local = [...target, 'okai.profiles[0].provider=ollama']
    expect(renderFails(modes.bundled, [...local,'okai.profiles[0].endpoint=http://model.lab.svc'])).toMatch(/HTTPS origin/)
    expect(renderFails(modes.bundled, [...local,'okai.profiles[0].endpoint=https://model.lab.svc'])).toMatch(/client TLS Secret/)
    const remote = [...target, 'okai.profiles[0].provider=openai', 'okai.profiles[0].endpoint=https://api.openai.com']
    expect(renderFails(modes.bundled, [...remote,'okai.profiles[0].allowObserved=true'])).toMatch(/Invalid OKAI profile/)
    expect(renderFails(modes.bundled, remote)).toMatch(/API key Secret/)
    const configured = [...remote,'okai.existingSecret=qa-provider-ref']
    expect(renderFails(modes.bundled, [...configured,'okai.management=console'])).toMatch(/cannot import/)
    const deployment = one(render(modes.bundled, configured), 'Deployment', 'qa-console')
    expect(deployment.spec.strategy.type).toBe('Recreate')
    const spec = deployment.spec.template.spec
    expect(spec.volumes.find((v: K8s) => v.name === 'okai-key').secret).toEqual({
      secretName:'qa-provider-ref', defaultMode:288, items:[{key:'api-key', path:'api-key'}],
    })
    expect(JSON.stringify(spec.initContainers)).not.toContain('okai-key')
    expect(spec.containers[0].volumeMounts).toContainEqual({ name:'okai-key',mountPath:'/run/secrets/ok-console/okai-key',readOnly:true })
  })

  it('renders the Console-managed Security policy by default and rejects invalid policy', () => {
    const env = (values: string[] = []) => one(render(modes.bundled, values), 'Deployment', 'qa-console').spec.template.spec.containers[0].env
    // Founder D1/D2: a Super Admin chooses TOTP Disabled or Required (starting Required); 60 minutes idle, 8 hours maximum.
    expect(env()).toEqual(expect.arrayContaining([
      { name: 'OK_CONSOLE_SECURITY_MANAGEMENT', value: 'console' },
      { name: 'OK_CONSOLE_SECURITY_LOCAL_TOTP', value: 'disabled' },
      { name: 'OK_CONSOLE_SECURITY_IDLE_MINUTES', value: '60' },
      { name: 'OK_CONSOLE_SECURITY_MAXIMUM_MINUTES', value: '480' },
    ]))
    const locked = ['security.management=deployment', 'security.localTotp=required', 'security.maximumMinutes=120']
    expect(env(locked)).toEqual(expect.arrayContaining([
      { name: 'OK_CONSOLE_SECURITY_MANAGEMENT', value: 'deployment' },
      { name: 'OK_CONSOLE_SECURITY_LOCAL_TOTP', value: 'required' },
      { name: 'OK_CONSOLE_SECURITY_MAXIMUM_MINUTES', value: '120' },
    ]))
    expect(JSON.stringify(env(['security.enabled=false']))).not.toContain('OK_CONSOLE_SECURITY_')
    expect(renderFails(modes.bundled, ['security.maximumMinutes=30'])).toMatch(/Security session lifetimes/)
    expect(renderFails(modes.bundled, ['security.localTotp=optional'])).toMatch(/Local TOTP required or disabled/)
    expect(renderFails(modes.bundled, ['security.profile=isolated-local'])).toMatch(/Local TOTP required or disabled/)
    const oidc = ['identity.oidc.enabled=true', 'identity.oidc.providerId=realm',
      'identity.oidc.issuer=https://keycloak.example.test/realms/qa', 'identity.oidc.clientId=console', 'identity.oidc.existingSecret=oidc']
    expect(env(oidc)).toEqual(expect.arrayContaining([{ name: 'OK_CONSOLE_SECURITY_MANAGEMENT', value: 'console' }]))
    expect(renderFails(modes.bundled, ['console.extraEnv[0].name=OK_CONSOLE_OIDC_REQUIRED_AMR'])).toMatch(/console.extraEnv/)
    expect(renderFails(modes.bundled, ['console.extraEnv[0].name=OK_CONSOLE_SECURITY_PROFILE'])).toMatch(/console.extraEnv/)
  })

  it('passes helm lint in both PostgreSQL modes', () => {
    for (const values of Object.values(modes)) {
      execFileSync('helm', ['lint', chart, ...values.flatMap((file) => ['-f', `${chart}/ci/${file}`])], { encoding: 'utf8', env: helmEnv })
    }
  })

  it('keeps every credential out of values: no default password, admin secret or bootstrap account', () => {
    const values = readFileSync(`${chart}/values.yaml`, 'utf8')
    expect(values).not.toMatch(/^\s*(password|adminPassword|secret|token|pepper|key)\s*:\s*\S/im)
    for (const [mode, files] of Object.entries(modes)) {
      const docs = render(files)
      const console = one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0]
      const env = Object.fromEntries(console.env.map((item: K8s) => [item.name, item]))
      // No exceptional file-provisioned access and no account file: the first admin is created by attended exec.
      expect(env.OK_CONSOLE_LOCAL_ACCESS_MODE.value, mode).toBe('disabled')
      expect(env.OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE, mode).toBeUndefined()
      expect(env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED.value).toBe('false')
      expect(env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION.value).toBe('false')
      expect(env.OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK).toBeUndefined()
      for (const pod of pods(docs)) {
        for (const container of containers(pod.spec)) {
          for (const item of container.env ?? []) {
            if (item.name.endsWith('_FILE')) expect(item.value, `${pod.name} ${item.name}`).toMatch(/^\/run\/secrets\//)
            else if (/PASSWORD|SECRET|TOKEN|PEPPER|PRIVATE/i.test(item.name)) {
              expect(item.value, `${pod.name} ${item.name}`).toBeUndefined()
              expect(item.valueFrom?.secretKeyRef, `${pod.name} ${item.name}`).toBeDefined()
            }
          }
        }
      }
      // Only chart-generated Secrets are rendered; external credentials stay in the operator's own Secret.
      expect(byKind(docs, 'Secret').map((item) => item.metadata.name).sort()).toEqual(['ok-console-observer-tls', 'qa-console-database', 'qa-generated', 'qa-observer-client', 'qa-tls'])
    }
  })

  it('generates fresh credentials per installation and never a constant default', () => {
    const [first, second] = [render(modes.bundled), render(modes.bundled)]
    const data = (docs: Doc[]) => one(docs, 'Secret', 'qa-generated').data
    for (const key of ['runtime-password', 'postgres-password', 'keys.json', 'pepper']) {
      expect(data(first)[key], key).toBeTruthy()
      expect(data(first)[key], key).not.toBe(data(second)[key])
    }
    const keys = JSON.parse(Buffer.from(data(first)['keys.json'], 'base64').toString())
    expect(Object.keys(keys)).toEqual(['session-key-1'])
    expect(Buffer.from(keys['session-key-1'], 'base64')).toHaveLength(32)
    expect(Buffer.from(Buffer.from(data(first).pepper, 'base64').toString(), 'base64')).toHaveLength(32)
    const tls = one(first, 'Secret', 'qa-tls')
    expect(Object.keys(tls.data).sort()).toEqual(['ca.crt', 'console.crt', 'console.key', 'postgresql.crt', 'postgresql.key'])
    expect(Object.keys(tls.data)).not.toContain('ca.key')
    const template = readFileSync(`${chart}/templates/secrets.yaml`, 'utf8')
    expect(template).toContain('lookup "v1" "Secret" $ns (include "okc.generated" .)')
  })

  it('gives the Console only the least-privilege runtime role over verified TLS', () => {
    for (const [mode, files] of Object.entries(modes)) {
      const docs = render(files)
      const url = new URL(one(docs, 'Secret', 'qa-console-database').stringData.url)
      expect(url.username, mode).toBe('ok_console_runtime')
      expect(url.search, mode).toBe('')
      const console = one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0]
      expect(console.env.find((item: K8s) => item.name === 'OK_CONSOLE_POSTGRES_CA_FILE').value).toMatch(/^\//)
      const migrate = migrateContainer(docs)
      const env = Object.fromEntries(migrate.env.map((item: K8s) => [item.name, item]))
      expect(env.PGSSLMODE.value).toBe('verify-full')
      expect(env.PGUSER.value ?? env.PGUSER.valueFrom.secretKeyRef.key).toBe(mode === 'bundled' ? 'postgres' : 'admin-username')
    }
    const bundled = render(modes.bundled)
    const postgres = one(bundled, 'StatefulSet', 'qa-postgresql').spec.template.spec.containers[0]
    expect(postgres.args).toEqual(expect.arrayContaining(['ssl=on', 'hba_file=/etc/openkubes/postgresql/pg_hba.conf']))
    const hba = one(bundled, 'ConfigMap', 'qa-postgresql').data['pg_hba.conf']
    expect(hba).toMatch(/hostssl/)
    expect(hba).not.toMatch(/^\s*host\s/m)
    expect(byKind(render(modes.external), 'StatefulSet')).toEqual([])
  })

  it('runs every pod non-root with a read-only root filesystem, seccomp and no service-account token', () => {
    for (const files of Object.values(modes)) {
      for (const pod of pods(render(files))) {
        expect(pod.spec.automountServiceAccountToken, pod.name).toBe(false)
        expect(pod.spec.enableServiceLinks, pod.name).toBe(false)
        expect(pod.spec.securityContext, pod.name).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } })
        for (const container of containers(pod.spec)) {
          expect(container.securityContext, `${pod.name}/${container.name}`).toMatchObject({
            allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } })
          expect(container.resources?.limits, `${pod.name}/${container.name}`).toBeDefined()
        }
      }
    }
    const console = one(render(modes.bundled), 'Deployment', 'qa-console').spec.template.spec.containers[0]
    expect(Object.keys(console)).toEqual(expect.arrayContaining(['startupProbe', 'readinessProbe', 'livenessProbe']))
    expect(console.readinessProbe.httpGet).toMatchObject({ path: '/health/ready', scheme: 'HTTPS' })
  })

  it('denies all traffic by default and allows only the needed paths', () => {
    for (const [mode, files] of Object.entries(modes)) {
      const docs = render(files)
      const policies = byKind(docs, 'NetworkPolicy')
      const deny = one(docs, 'NetworkPolicy', 'qa-default-deny')
      expect(deny.spec).toEqual({
        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'openkubes-console', 'app.kubernetes.io/instance': 'qa' } },
        policyTypes: ['Ingress', 'Egress'],
      })
      // Every workload pod is selected by the default deny and by its own policy.
      for (const pod of pods(docs)) {
        const own = policies.filter((policy) => policy !== deny &&
          Object.entries(policy.spec.podSelector.matchLabels).every(([key, value]) => pod.labels[key] === value))
        expect(own.length, `${mode} ${pod.name}`).toBe(1)
      }
      const console = one(docs, 'NetworkPolicy', 'qa-console')
      expect(console.spec.ingress, mode).toEqual([])
    }
    const postgres = one(render(modes.bundled), 'NetworkPolicy', 'qa-postgresql')
    expect(postgres.spec.egress).toEqual([])
    expect(postgres.spec.ingress[0].from.map((peer: K8s) => peer.podSelector.matchLabels['app.kubernetes.io/component']))
      .toEqual(['console'])
  })

  it('migrates with the okdev SQL and the identical roles in init containers, so helm install --wait works', () => {
    const okdevRoles = /psql_admin -v pw="\$\(cat "\$STATE\/pg-runtime"\)" >\/dev\/null <<'SQL'\n([\s\S]*?)\nSQL/.exec(readFileSync(okdev, 'utf8'))?.[1]
    expect(okdevRoles).toBeTruthy()
    expect(readFileSync(`${chart}/files/runtime-roles.sql`, 'utf8')).toBe(`${okdevRoles}\n`)
    for (const [mode, files] of Object.entries(modes)) {
      const docs = render(files)
      // No Helm hook: a post-install hook Job deadlocked `helm install --wait` (the Console waited for its schema).
      expect(byKind(docs, 'Job'), mode).toEqual([])
      for (const doc of docs) expect(doc.metadata.annotations?.['helm.sh/hook'], `${mode} ${doc.kind}/${doc.metadata.name}`).toBeUndefined()
      const spec = one(docs, 'Deployment', 'qa-console').spec.template.spec
      expect(spec.initContainers.map((container: K8s) => container.name), mode).toEqual(['migrations-sql', 'migrate'])
      expect(spec.initContainers[0].args.join(' ')).toContain('/app/bff/security/postgres')
      const migrate = migrateContainer(docs)
      // Concurrent replicas serialize on one advisory lock; the roles run in the same psql session.
      expect(migrate.args[0]).toContain('pg_advisory_lock(8787001)')
      // Kubernetes expands $(VAR) in args and turns $$ into $: dollar-quoted SQL would reach psql broken.
      expect(migrate.args[0]).not.toContain('$$')
      expect(migrate.args[0]).toContain('ON_ERROR_STOP=1')
      const roles = migrate.env.find((item: K8s) => item.name === 'OKC_ROLES_SQL').value
      expect(roles).not.toMatch(/okdev_/)
      expect(roles).toContain('GRANT SELECT, INSERT, UPDATE ON ok_identity.accounts TO ok_console_runtime;')
      expect(roles).toContain("PASSWORD :'pw'")
      // The migration identity reaches the migrate init container only, never the Console container.
      expect(migrate.env.find((item: K8s) => item.name === 'PGPASSWORD').valueFrom.secretKeyRef.key, mode)
        .toBe(mode === 'bundled' ? 'postgres-password' : 'admin-password')
      const consoleContainer = spec.containers[0]
      expect(JSON.stringify(consoleContainer)).not.toMatch(/postgres-password|admin-password|admin-username|runtime-password/)
    }
  })

  it('rolls PostgreSQL and the Console when the certificate names change (new chart CA)', () => {
    const pki = (sets: string[] = []) => {
      const docs = render(modes.bundled, sets)
      return { inputs: one(docs, 'Secret', 'qa-tls').metadata.annotations['openkubes.io/pki-inputs'],
        postgresql: one(docs, 'StatefulSet', 'qa-postgresql').spec.template.metadata.annotations['checksum/pki'],
        console: one(docs, 'Deployment', 'qa-console').spec.template.metadata.annotations['checksum/pki'] }
    }
    const before = pki()
    // Golden value: the hash of the certificate names must never change for unchanged names, or every installation
    // would be re-issued a new CA on upgrade.
    expect(before.inputs).toBe(GOLDEN_PKI_INPUTS)
    expect(before.postgresql).toBe(before.inputs)
    expect(before.console).toBe(before.inputs)
    // Enabling registration adds the receiver host to the Console certificate: the set is re-issued, both roll.
    const after = pki(['registration.enabled=true', 'registration.outbound.url=https://receiver.example.test:30789/api/cluster-connection/v0alpha1/observations'])
    expect(after.inputs).not.toBe(before.inputs)
    expect(after.postgresql).toBe(after.inputs)
    expect(after.console).toBe(after.inputs)
  })

  describe('internal PKI is independent of external HTTPS (v1.2.7)', () => {
    const service = ['qa-console', 'qa-console.okc', 'qa-console.okc.svc', 'qa-console.okc.svc.cluster.local']
    const receiver = 'registration.outbound.url=https://receiver.example.test:30789/api/cluster-connection/v0alpha1/observations'
    const ingress = (host: string) => ['ingress.enabled=true', `ingress.host=${host}`, `console.origin=https://${host}`]
    const material = (sets: string[] = []) => {
      const docs = render(modes.bundled, sets)
      const tls = one(docs, 'Secret', 'qa-tls')
      const decode = (key: string) => Buffer.from(tls.data[key], 'base64').toString()
      return { cert: decode('console.crt'), key: decode('console.key'), ca: decode('ca.crt'),
        annotations: tls.metadata.annotations as Record<string, string>,
        sans: new X509Certificate(decode('console.crt')).subjectAltName,
        checksums: [one(docs, 'Deployment', 'qa-console'), one(docs, 'StatefulSet', 'qa-postgresql')]
          .map((doc) => doc.spec.template.metadata.annotations['checksum/pki']) }
    }

    it('never issues the Ingress host internally, so an Ingress host change neither changes nor rolls the PKI', () => {
      const a = material(ingress('console.example.test'))
      const b = material(ingress('portal.example.test'))
      expect(a.sans).not.toMatch(/console\.example\.test/)
      expect(JSON.parse(a.annotations['openkubes.io/pki-names'])).toEqual({ console: service, consoleIps: [], postgresql: expect.any(Array) })
      expect(b.annotations['openkubes.io/pki-inputs']).toBe(a.annotations['openkubes.io/pki-inputs'])
      expect(a.checksums).toEqual([a.annotations['openkubes.io/pki-inputs'], a.annotations['openkubes.io/pki-inputs']])
      expect(b.checksums).toEqual(a.checksums)
      expect(checkInternalTls({ ...a, dns: service }).failures).toEqual([])
      expect(checkInternalTls({ ...a, dns: ['console.example.test'] }).failures).toEqual(['NAME_NOT_COVERED console.example.test'])
    })

    it('keeps the direct origin and the receiver host, also when the receiver shares the Ingress host', () => {
      expect(material().sans).toMatch(/DNS:console\.example\.test/)
      const direct = material(['ingress.enabled=true', 'ingress.host=edge.example.test', 'console.origin=https://direct.example.test'])
      expect(direct.sans).toMatch(/DNS:direct\.example\.test/)
      expect(direct.sans).not.toMatch(/edge\.example\.test/)
      const shared = material([...ingress('receiver.example.test'), 'registration.enabled=true', receiver])
      expect(checkInternalTls({ ...shared, dns: service, hosts: ['receiver.example.test'] }).failures).toEqual([])
      const ip = material(['registration.enabled=true', 'registration.outbound.url=https://192.0.2.10:30789/api/cluster-connection/v0alpha1/observations'])
      expect(checkInternalTls({ ...ip, hosts: ['192.0.2.10'] }).failures).toEqual([])
    })

    it('the check rejects a foreign key, a foreign chain and a leaf outside its validity', () => {
      const a = material()
      const b = material()
      expect(checkInternalTls({ ...a, key: b.key }).failures).toEqual(['KEY_MISMATCH'])
      expect(checkInternalTls({ ...a, ca: b.ca }).failures).toEqual(['CHAIN_NOT_TO_CA'])
      expect(checkInternalTls({ ...a, time: Date.now() + 11 * 365 * 86_400_000 }).failures).toEqual(['LEAF_NOT_CURRENT', 'CA_NOT_CURRENT'])
    })

    const names = (sets: string[] = []) => {
      const env = one(render(modes.bundled, sets), 'Deployment', 'qa-console').spec.template.spec.containers[0].env
      return expectedNames(env.find((item: K8s) => item.name === 'OK_CONSOLE_INTERNAL_TLS_NAMES').value)
    }

    it('startup and the preflight require every internal name of the candidate, never an Ingress-only host', () => {
      expect(names(ingress('console.example.test'))).toEqual({ dns: ['qa-console.okc.svc'], hosts: [] })
      expect(names()).toEqual({ dns: ['qa-console.okc.svc', 'console.example.test'], hosts: [] })
      expect(names(['registration.enabled=true', 'registration.outbound.url=https://192.0.2.10:30789/api/cluster-connection/v0alpha1/observations']))
        .toEqual({ dns: ['qa-console.okc.svc', 'console.example.test'], hosts: ['192.0.2.10'] })
      // Codex C review: a retained certificate for the direct origin one.example.test fails the candidate two.example.test.
      const one_ = material(['console.origin=https://one.example.test'])
      expect(checkInternalTls({ ...one_, ...names(['console.origin=https://one.example.test']) }).failures).toEqual([])
      expect(checkInternalTls({ ...one_, ...names(['console.origin=https://two.example.test']) }).failures)
        .toEqual(['NAME_NOT_COVERED two.example.test'])
    })

    it('renders the restricted TLS preflight Pod only for helm template, never in a release', () => {
      expect(byKind(render(modes.bundled), 'Pod')).toEqual([])
      const pod = one(render(modes.bundled, ['tls.preflightPod=true']), 'Pod', 'qa-console-tls-preflight')
      expect(pod.metadata.namespace).toBe('okc')
      expect(pod.spec).toMatchObject({ restartPolicy: 'Never', automountServiceAccountToken: false, activeDeadlineSeconds: 120,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } } })
      expect(pod.spec.securityContext.fsGroup).toBe(one(render(modes.bundled), 'Deployment', 'qa-console').spec.template.spec.securityContext.fsGroup)
      const [check] = pod.spec.containers
      expect(check.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } })
      expect(check.command).toEqual(['/nodejs/bin/node', 'bff/internalTls.mjs', '--expect-names', '{"dns":["qa-console.okc.svc","console.example.test"],"ips":[]}'])
      expect(check.volumeMounts).toEqual([{ name: 'tls', mountPath: '/run/secrets/ok-console/tls', readOnly: true }])
      const upgrade = spawnSync('helm', ['template', 'qa', chart, '--namespace', 'okc', '--is-upgrade', '-f', `${chart}/ci/bundled-values.yaml`,
        '--set', 'tls.preflightPod=true'], { encoding: 'utf8', env: helmEnv })
      expect(upgrade.stderr).toMatch(/tls.preflightPod is only for helm template|missing or unreadable on upgrade/)
      expect(upgrade.status).not.toBe(0)
    })

    it('never mints on upgrade: without the existing Secret (no cluster access, or deleted) the upgrade stops', () => {
      const upgrade = spawnSync('helm', ['template', 'qa', chart, '--namespace', 'okc', '--is-upgrade', '-f', `${chart}/ci/bundled-values.yaml`],
        { encoding: 'utf8', env: helmEnv })
      expect(upgrade.status).not.toBe(0)
      expect(upgrade.stderr).toMatch(/Secret okc\/qa-tls is missing or unreadable on upgrade/)
      expect(upgrade.stderr).toMatch(/tls.retainExisting=true after the TLS preflight/)
    })

    it('refuses an Ingress Secret that the chart manages internally', () => {
      for (const name of ['qa-tls', 'qa-generated', 'qa-observer-client', 'ok-console-observer-tls']) {
        expect(renderFails(modes.bundled, ['ingress.enabled=true', `ingress.tlsSecret=${name}`])).toMatch(/manages for the internal PKI/)
      }
      expect(byKind(render(modes.bundled, ['ingress.enabled=true', 'ingress.tlsSecret=console-cert']), 'Ingress')[0].spec.tls[0].secretName).toBe('console-cert')
    })
  })

  it('enables registration with the receiver URL alone: the release pins the vendored Producer chart and image', () => {
    const url = 'https://receiver.example.test:30789/api/cluster-connection/v0alpha1/observations'
    const docs = render(modes.bundled, ['registration.enabled=true', `registration.outbound.url=${url}`, observerImage])
    const { chart } = JSON.parse(one(docs, 'ConfigMap', 'qa-console-enrollment').data['enrollment.json'])
    // The archive is the release of the Producer chart this chart vendors (charts/), so both move together.
    const vendored = /^version: (\S+)$/m.exec(readFileSync(new URL('./openkubes-console/charts/openkubes-observed-state-producer/Chart.yaml', import.meta.url), 'utf8'))![1]
    expect(chart.archive).toBe(`https://github.com/openkubes/openkubes/releases/download/console-observer-chart-v${vendored}/openkubes-observed-state-producer-${vendored}.tgz`)
    expect(chart.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(chart.image).toBe(`registry.example.test/observed-state-producer@sha256:${'b'.repeat(64)}`)
    // Without the receiver URL the chart names the one missing value.
    expect(renderFails(modes.bundled, ['registration.enabled=true'])).toMatch(/registration.outbound.url must be/)
  })

  it('configures Outbound registration: enrollment file, receiver port, certificate name and NetworkPolicy', () => {
    const docs = render(modes.bundled, [...registration, 'registration.outbound.service.type=NodePort', 'registration.outbound.service.nodePort=30789',
      'accessProfiles.existingSecret=console-access'])
    const enrollment = JSON.parse(one(docs, 'ConfigMap', 'qa-console-enrollment').data['enrollment.json'])
    expect(enrollment).toEqual({
      chart: { archive: 'https://charts.example.test/producer-0.8.0.tgz', sha256: H, image: `registry.example.test/producer@sha256:${H}` },
      outbound: { url: 'https://receiver.example.test:30789/api/cluster-connection/v0alpha1/observations', namespace: 'openkubes-observer',
        listenPort: 8789, caFile: '/run/secrets/ok-console/tls/ca.crt' },
    })
    const consoleContainer = one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0]
    const env = Object.fromEntries(consoleContainer.env.map((item: K8s) => [item.name, item.value]))
    expect(env.OK_CONSOLE_ENROLLMENT_FILE).toBe('/run/secrets/ok-console/enrollment/enrollment.json')
    expect(env.OK_CONSOLE_KUBECONFIG_PROFILES_FILE).toBe('/run/secrets/ok-console/access/profiles.json')
    expect(consoleContainer.ports).toContainEqual({ name: 'receiver', containerPort: 8789, protocol: 'TCP' })
    expect(one(docs, 'Service', 'qa-console-receiver').spec).toMatchObject({ type: 'NodePort',
      ports: [{ name: 'receiver', port: 8789, targetPort: 'receiver', protocol: 'TCP', nodePort: 30789 }] })
    // The receiver presents the Console certificate: its host must be in it.
    const pem = Buffer.from(one(docs, 'Secret', 'qa-tls').data['console.crt'], 'base64').toString()
    expect(new X509Certificate(pem).checkHost('receiver.example.test')).toBe('receiver.example.test')
    // The Console port stays closed; the receiver port is open to any (certificate-authenticated) Producer.
    expect(one(docs, 'NetworkPolicy', 'qa-console').spec.ingress).toEqual([{ ports: [{ protocol: 'TCP', port: 8789 }] }])
    expect(renderFails(['bundled-values.yaml'], [...registration, 'producer.enabled=false'])).toMatch(/requires the primary Producer/)
    expect(renderFails(['bundled-values.yaml'], [...registration, 'identity.local.enabled=false'])).toMatch(/requires identity.local.enabled/)
    expect(renderFails(['bundled-values.yaml'], [...registration, 'registration.producerChart.image=producer:0.8.0'])).toMatch(/digest-pinned/)
    expect(renderFails(['bundled-values.yaml'], [...registration, 'registration.outbound.url=https://receiver.example.test/x'])).toMatch(/outbound.url/)
    expect(renderFails(['external-values.yaml'], registration)).toMatch(/terminal.clientId and registration.terminal.jwks are required/)
    expect(renderFails(['bundled-values.yaml'], ['accessProfiles.existingSecret=console-access'])).toMatch(/requires registration.enabled, or the bundled observer with producer.clusterUid/)
  })

  it('serves native access for the Local Cluster without registration only with the bundled observer pinned to its UID', () => {
    const uid = '71fe8042-381c-4640-8349-79057bd64067'
    const docs = render(['bundled-values.yaml'], ['accessProfiles.existingSecret=console-access', `producer.clusterUid=${uid}`])
    const deployment = one(docs, 'Deployment', 'qa-console')
    const container = deployment.spec.template.spec.containers.find((item: { name: string }) => item.name === 'console')
    const env = Object.fromEntries(container.env.map((item: { name: string, value?: string }) => [item.name, item.value]))
    expect(env).toMatchObject({ OK_CONSOLE_KUBECONFIG_PROFILES_FILE: '/run/secrets/ok-console/access/profiles.json',
      OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: uid, OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      // The Console's own namespace is on the managed cluster: always protected from assignment.
      OK_CONSOLE_NAMESPACE: 'okc' })
    expect(env.OK_CONSOLE_ENROLLMENT_FILE).toBeUndefined()
    // Without access profiles nothing changes (zero-values render).
    const plain = one(render(['bundled-values.yaml']), 'Deployment', 'qa-console').spec.template.spec.containers.find((item: { name: string }) => item.name === 'console')
    expect(plain.env.some((item: { name: string }) => item.name === 'OK_CONSOLE_NAMESPACE')).toBe(false)
    expect(deployment.spec.strategy).toEqual({ type: 'Recreate' })
    expect(deployment.spec.template.spec.volumes.find((item: { name: string }) => item.name === 'access').secret.secretName).toBe('console-access')
    // Without the pin, or with an external Producer instead of the bundled observer, the Local Cluster is not identified.
    expect(renderFails(['bundled-values.yaml'], ['accessProfiles.existingSecret=console-access', 'observer.enabled=false',
      `producer.clusterUid=${uid}`])).toMatch(/requires registration.enabled, or the bundled observer/)
  })

  it('renders the attended first-admin step and makes the Console pod exec-ready with its database settings', () => {
    const docs = render(modes.bundled)
    const console = one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0]
    const env = Object.fromEntries(console.env.map((item: K8s) => [item.name, item.value]))
    expect(env).toMatchObject({ OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'standalone',
      OK_CONSOLE_POSTGRES_URL_FILE: '/run/secrets/ok-console/postgres/url', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: '/run/secrets/ok-console/session/keys.json' })
    // Distroless keeps node in /nodejs/bin: `kubectl exec ... -- node bff/cli/...` needs it on PATH.
    expect(env.PATH.split(':')[0]).toBe('/nodejs/bin')
    const notes = execFileSync('helm', ['install', 'qa', chart, '--dry-run=client', '-n', 'okc', '-f', `${chart}/ci/bundled-values.yaml`], { encoding: 'utf8', env: helmEnv })
    expect(notes).toContain('kubectl -n okc exec -it deploy/qa-console -- \\')
    expect(notes).toContain('/nodejs/bin/node bff/cli/bootstrapAdmin.mjs --reason')
  })

  it('sets the standalone profile env and none of the settings it forbids', () => {
    const console = one(render(modes.bundled, ['observer.enabled=false']), 'Deployment', 'qa-console').spec.template.spec.containers[0]
    const env = Object.fromEntries(console.env.map((item: K8s) => [item.name, item.value]))
    expect(env).toMatchObject({ OK_CONSOLE_PROFILE: 'standalone', OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled', OK_CONSOLE_LOCAL_TLS_CERT_FILE: '/run/secrets/ok-console/tls/tls.crt',
      OK_CONSOLE_LOCAL_TLS_KEY_FILE: '/run/secrets/ok-console/tls/tls.key', OK_CONSOLE_BFF_HOST: '0.0.0.0', OK_CONSOLE_BFF_PORT: '8787' })
    for (const name of ['OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED', 'OK_CONSOLE_DEPLOYMENT_POLICY', 'OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK',
      'OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE', 'OK_CONSOLE_LOCAL_SINGLE_OPERATOR', 'OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256',
      'OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE', 'OK_CONSOLE_LOCAL_CANONICAL', 'OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE']) expect(env[name], name).toBeUndefined()
    expect(env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED).toBe('false')
    expect(env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION).toBe('false')
    // Without a Producer, sessions must be scoped to the built-in sample observation's environment or every read is 403.
    const sample = JSON.parse(readFileSync(fileURLToPath(new URL('../../bff/fixtures/observed-state.json', import.meta.url)), 'utf8'))
    expect(env.OK_CONSOLE_ENVIRONMENT_ID).toBe(sample.environment.id)
  })

  it('applies every migration okdev applies, from the image, in the same order', () => {
    const list = /for f in ([\s\S]*?); do\n\s*psql_admin < "bff\/security\/postgres/.exec(readFileSync(okdev, 'utf8'))?.[1]
    const okdevFiles = list?.replace(/\\\n/g, ' ').trim().split(/\s+/).map((name) => `${name}.sql`)
    const imageFiles = readdirSync(fileURLToPath(new URL('../../bff/security/postgres', import.meta.url))).filter((name) => name.endsWith('.sql')).sort()
    expect(okdevFiles).toEqual(imageFiles)
  })

  it('passes the enabled add-ons from values (GitOps) to the Console; [] enables none', () => {
    const envOf = (sets: string[] = []) => Object.fromEntries(one(render(modes.bundled, sets), 'Deployment', 'qa-console').spec.template.spec.containers[0].env
      .map((item: K8s) => [item.name, item.value]))
    expect(envOf().OK_CONSOLE_ADDONS).toBe('resource-explorer,observability,security-posture,resource-map')
    expect(envOf(['addOns.enabled={observability}']).OK_CONSOLE_ADDONS).toBe('observability')
    expect(envOf(['addOns.enabled=null']).OK_CONSOLE_ADDONS ?? '').toBe('')
  })

  it('App Catalog M2: a memory-backed, size-limited Helm work directory only with app-catalog enabled', () => {
    const podOf = (sets: string[] = []) => one(render(modes.bundled, sets), 'Deployment', 'qa-console').spec.template.spec
    const plain = podOf()
    expect(plain.volumes.map((volume: K8s) => volume.name)).not.toContain('catalog-work')
    expect(plain.containers[0].volumeMounts.map((mount: K8s) => mount.name)).not.toContain('catalog-work')
    const enabled = podOf(['addOns.enabled={app-catalog}'])
    expect(enabled.volumes).toContainEqual({ name: 'catalog-work', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } })
    expect(enabled.containers[0].volumeMounts).toContainEqual({ name: 'catalog-work', mountPath: '/run/ok-console/catalog' })
    expect(enabled.containers[0].securityContext.readOnlyRootFilesystem).toBe(true)
  })

  it('Object Storage (OK-293): off by default; with an endpoint, verified-TLS env and read-only CA and reader mounts only', () => {
    const podOf = (sets: string[] = []) => one(render(modes.bundled, sets), 'Deployment', 'qa-console').spec.template.spec
    const names = (items: K8s[] = []) => items.map((item: K8s) => item.name)
    const plain = podOf()
    expect(names(plain.containers[0].env).filter((name: string) => name.startsWith('OK_CONSOLE_OBJECT_STORAGE'))).toEqual([])
    expect(names(plain.volumes)).not.toContain('object-storage-reader')
    // Enabled without an endpoint: the page says Not configured; nothing is mounted.
    expect(names(podOf(['addOns.enabled={object-storage}']).volumes)).not.toContain('object-storage-reader')
    const configured = ['addOns.enabled={object-storage}', 'objectStorage.endpoint=https://rustfs-svc.object-storage.svc:9000',
      'objectStorage.caSecret=object-storage-ca', 'objectStorage.readerSecret=object-storage-console-reader']
    const pod = podOf(configured)
    const env = Object.fromEntries(pod.containers[0].env.map((item: K8s) => [item.name, item.value]))
    expect(env).toMatchObject({ OK_CONSOLE_OBJECT_STORAGE_ENDPOINT: 'https://rustfs-svc.object-storage.svc:9000',
      OK_CONSOLE_OBJECT_STORAGE_CA_FILE: '/run/secrets/ok-console/object-storage/ca/ca.crt',
      OK_CONSOLE_OBJECT_STORAGE_CREDENTIALS_DIR: '/run/secrets/ok-console/object-storage/reader' })
    expect(env.OK_CONSOLE_OBJECT_STORAGE_TLS_SERVER_NAME).toBeUndefined()
    expect(JSON.stringify(pod.containers[0].env)).not.toMatch(/ACCESS_(KEY_ID|SECRET_KEY)|valueFrom/)
    expect(pod.volumes).toContainEqual({ name: 'object-storage-reader', secret: { secretName: 'object-storage-console-reader', defaultMode: 288,
      items: [{ key: 'ACCESS_KEY_ID', path: 'ACCESS_KEY_ID' }, { key: 'ACCESS_SECRET_KEY', path: 'ACCESS_SECRET_KEY' }] } })
    expect(pod.volumes).toContainEqual({ name: 'object-storage-ca', secret: { secretName: 'object-storage-ca', defaultMode: 288, items: [{ key: 'ca.crt', path: 'ca.crt' }] } })
    expect(pod.containers[0].volumeMounts).toContainEqual({ name: 'object-storage-reader', mountPath: '/run/secrets/ok-console/object-storage/reader', readOnly: true })
    expect(pod.initContainers.flatMap((container: K8s) => names(container.volumeMounts))).not.toContain('object-storage-reader')
    expect(renderFails(modes.bundled, ['addOns.enabled={object-storage}', 'objectStorage.endpoint=http://rustfs:9000',
      'objectStorage.caSecret=a', 'objectStorage.readerSecret=b'])).toMatch(/https/)
    expect(renderFails(modes.bundled, ['addOns.enabled={object-storage}', 'objectStorage.endpoint=https://rustfs:9000', 'objectStorage.caSecret=a']))
      .toMatch(/objectStorage.readerSecret/)
  })

  it('Object Storage (OK-293 D4): values from a chart without objectStorage, as helm upgrade --reuse-values keeps them', () => {
    // --reuse-values replaces the chart defaults with the previous release's values, so objectStorage or its later key caKey
    // is missing; `=null` removes a key the same way. Enabling the add-on must still mount the CA under key ca.crt.
    const caOf = (sets: string[]) => one(render(modes.bundled, sets), 'Deployment', 'qa-console').spec.template.spec.volumes
      .find((volume: K8s) => volume.name === 'object-storage-ca')
    const enable = ['addOns.enabled={object-storage}', 'objectStorage.endpoint=https://rustfs-svc.object-storage.svc:9000',
      'objectStorage.caSecret=object-storage-ca', 'objectStorage.readerSecret=object-storage-console-reader']
    const expected = { name: 'object-storage-ca', secret: { secretName: 'object-storage-ca', defaultMode: 288, items: [{ key: 'ca.crt', path: 'ca.crt' }] } }
    expect(caOf([...enable, 'objectStorage.caKey=null'])).toEqual(expected)
    expect(caOf([...enable, 'objectStorage.caKey='])).toEqual(expected)
    expect(caOf([...enable, 'objectStorage.caKey=bundle.pem']).secret.items).toEqual([{ key: 'bundle.pem', path: 'ca.crt' }])
    // The add-on enabled while objectStorage is missing entirely: rendered as Not configured (no mounts), no nil-pointer failure.
    const bare = one(render(modes.bundled, ['addOns.enabled={object-storage}', 'objectStorage=null']), 'Deployment', 'qa-console').spec.template.spec
    expect(bare.volumes.map((volume: K8s) => volume.name)).not.toContain('object-storage-ca')
    expect(bare.containers[0].env.map((item: K8s) => item.name)).toContain('OK_CONSOLE_ADDONS')
    expect(bare.containers[0].env.map((item: K8s) => item.name).filter((name: string) => name.startsWith('OK_CONSOLE_OBJECT_STORAGE'))).toEqual([])
  })

  it('installs with no values at all: default image, localhost origin, bundled PostgreSQL, browser setup', () => {
    // A release pins observer.image in values.yaml; this stands in for that pin.
    const docs = render([], [observerImage])
    const console = one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0]
    expect(console.image).toMatch(/^ghcr\.io\/openkubes\/ok-console:/)
    expect(console.env).toContainEqual({ name: 'OK_CONSOLE_ORIGIN', value: 'https://localhost:8443' })
    expect(byKind(docs, 'StatefulSet').map((doc: K8s) => doc.metadata.name)).toEqual(['qa-postgresql'])
    const ingress = render([], [observerImage, 'ingress.enabled=true', 'ingress.host=console.example.test'])
    expect(one(ingress, 'Deployment', 'qa-console').spec.template.spec.containers[0].env).toContainEqual({ name: 'OK_CONSOLE_ORIGIN', value: 'https://console.example.test' })
  })

  it('observes its own cluster out of the box over a per-installation trust with the local identity (Option A)', () => {
    const docs = render(modes.bundled)
    const env = Object.fromEntries(one(docs, 'Deployment', 'qa-console').spec.template.spec.containers[0].env.map((item: K8s) => [item.name, item.value]))
    expect(env).toMatchObject({ OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_ENVIRONMENT_ID: 'local',
      OK_CONSOLE_OBSERVED_STATE_URL: 'https://ok-console-observer.okc.svc:8443/api/console-observed-state/v0alpha2' })
    const observer = Object.fromEntries(one(docs, 'Deployment', 'ok-console-observer').spec.template.spec.containers[0].env.map((item: K8s) => [item.name, item.value]))
    expect(observer).toMatchObject({ OK_OBSERVER_TLS_CLIENT_IDENTITY: 'dns:ok-console.local.svc', OK_OBSERVER_ENVIRONMENT_ID: 'local', OK_OBSERVER_HOSTING_ROLE: 'management' })
    const server = secretData(docs, 'ok-console-observer-tls')
    const client = secretData(docs, 'qa-observer-client')
    // The CA key is discarded: only certificates and the two leaf keys are stored.
    expect(Object.keys(server).sort()).toEqual(['client-ca.crt', 'tls.crt', 'tls.key'])
    expect(Object.keys(client).sort()).toEqual(['ca.crt', 'tls.crt', 'tls.key'])
    expect(client['ca.crt']).toBe(server['client-ca.crt'])
    const ca = new X509Certificate(server['client-ca.crt'])
    const clientCert = new X509Certificate(client['tls.crt'])
    const serverCert = new X509Certificate(server['tls.crt'])
    // Exactly one DNS SAN and no URI SAN: never a SPIFFE workload identity.
    expect(clientCert.subjectAltName).toBe('DNS:ok-console.local.svc')
    expect(serverCert.subjectAltName).toContain('DNS:ok-console-observer.okc.svc')
    expect(serverCert.subjectAltName).not.toContain('ok-console.local.svc')
    expect(clientCert.verify(ca.publicKey) && serverCert.verify(ca.publicKey)).toBe(true)
    // A second, independent installation gets its own CA: its Console certificate is not trusted by this observer.
    const other = secretData(render(modes.bundled), 'qa-observer-client')
    expect(other['ca.crt']).not.toBe(server['client-ca.crt'])
    expect(new X509Certificate(other['tls.crt']).verify(ca.publicKey)).toBe(false)
    expect(renderFails(modes.bundled, ['producer.enabled=true', 'producer.clientTlsSecret=x'])).toMatch(/not both/)
    expect(renderFails(modes.bundled, ['observer.tls.clientIdentity=spiffe://openkubes.io/ns/okc/sa/console'])).toMatch(/local identity/)
    expect(renderFails(modes.bundled, ['observer.tls.existingSecret=mine'])).toMatch(/generated by this chart/)
  })

  it('owner-provisioned observer RBAC: the release keeps only namespace-local grants and the owner render is the rest', () => {
    const vm = ['observer.vmInventory.namespaces={vm-a,okc}']
    const outside = (doc: Doc) => doc.kind.startsWith('Cluster') || (/Role/.test(doc.kind) && doc.metadata.namespace !== 'okc')
    const key = (doc: Doc) => `${doc.kind}/${doc.metadata.namespace ?? ''}/${doc.metadata.name}`
    const owned = render(modes.bundled, vm)
    const external = render(modes.bundled, [...vm, 'observer.rbac.create=false'])
    expect(owned.filter(outside).map(key).sort()).toEqual([
      'ClusterRole//okc-ok-console-observer-observer', 'ClusterRole//okc-ok-console-observer-observer-resource-inventory',
      'ClusterRoleBinding//okc-ok-console-observer-observer', 'ClusterRoleBinding//okc-ok-console-observer-observer-resource-inventory',
      'Role/vm-a/okc-ok-console-observer-observer-vm-inventory', 'RoleBinding/vm-a/okc-ok-console-observer-observer-vm-inventory'])
    expect(external.filter(outside)).toEqual([])
    // Same-namespace grants stay with the release; nothing else changes apart from the ownership marker.
    expect(external.map(key).sort()).toEqual(owned.filter((doc) => !outside(doc)).map(key).sort())
    const marker = (docs: Doc[]) => one(docs, 'ServiceAccount', 'ok-console-observer').metadata.annotations?.['openkubes.io/rbac']
    expect([marker(owned), marker(external)]).toEqual(['chart', 'external'])
    const observer = (docs: Doc[]) => one(docs, 'Deployment', 'ok-console-observer').spec.template
    expect(observer(external)).toEqual(observer(owned))
    // The owner renders exactly the omitted grants from the same values.
    const owner = render(modes.bundled, [...vm, 'observer.rbac.create=false', 'observer.rbac.ownerManifest=true'])
      .filter((doc) => /Role/.test(doc.kind))
    expect(owner.map(key).sort()).toEqual(owned.filter(outside).map(key).sort())
    expect(renderFails(modes.bundled, ['observer.rbac.ownerManifest=true'])).toMatch(/requires rbac.create=false/)
    // Render-only (Codex A finding): an upgrade with the owner manifest is refused, so the release keeps its local grants.
    const upgrade = spawnSync('helm', ['template', 'qa', chart, '--namespace', 'okc', '--is-upgrade', '-f', `${chart}/ci/bundled-values.yaml`,
      '--set', 'observer.rbac.create=false', '--set', 'observer.rbac.ownerManifest=true'], { encoding: 'utf8', env: helmEnv })
    expect(upgrade.status).not.toBe(0)
    expect(upgrade.stderr).toMatch(/never install or upgrade with it/)
    // With the v1.2.7 internal PKI an offline upgrade render stops before RBAC (no existing <release>-tls to reuse), so
    // "an external upgrade keeps every local grant" is asserted by the Producer chart test and live in the upgrade matrix (P2).
    const externalUpgrade = spawnSync('helm', ['template', 'qa', chart, '--namespace', 'okc', '--is-upgrade', '-f', `${chart}/ci/bundled-values.yaml`,
      ...vm.flatMap((set) => ['--set', set]), '--set', 'observer.rbac.create=false'], { encoding: 'utf8', env: helmEnv })
    expect(externalUpgrade.stderr).toMatch(/qa-tls is missing or unreadable on upgrade/)
  })

  it('fails closed on missing or unsafe settings', () => {
    expect(renderFails(['bundled-values.yaml'], ['console.origin=http://console.example.test'])).toMatch(/exact HTTPS origin/)
    expect(renderFails(['bundled-values.yaml'], ['postgresql.mode=sqlite'])).toMatch(/bundled or external/)
    expect(renderFails(['external-values.yaml'], ['postgresql.external.existingSecret='])).toMatch(/existingSecret \(or adminSecret and caSecret\) is required/)
    expect(renderFails(['bundled-values.yaml'], ['observer.enabled=false', 'producer.enabled=true'])).toMatch(/clientTlsSecret is required/)
    expect(renderFails(['bundled-values.yaml'], ['observer.enabled=false', 'producer.enabled=true', 'producer.clientTlsSecret=x'])).toMatch(/environmentId is required/)
  })

  // Chart 0.1.2: private issuer names, ingress backend annotations, operator-managed PostgreSQL Secrets, configurable PDB.
  it('adds hostAliases and Service annotations only when set, so the zero-values installation is unchanged', () => {
    const plain = render([], [observerImage])
    expect(one(plain, 'Deployment', 'qa-console').spec.template.spec.hostAliases).toBeUndefined()
    expect(one(plain, 'Service', 'qa-console').metadata.annotations).toBeUndefined()
    expect(byKind(plain, 'PodDisruptionBudget')).toEqual([])
    const docs = render([], [observerImage, 'console.hostAliases[0].ip=192.0.2.10', 'console.hostAliases[0].hostnames[0]=keycloak.example.internal',
      'service.annotations.traefik\\.ingress\\.kubernetes\\.io/service\\.serversscheme=https'])
    expect(one(docs, 'Deployment', 'qa-console').spec.template.spec.hostAliases).toEqual([{ ip: '192.0.2.10', hostnames: ['keycloak.example.internal'] }])
    expect(one(docs, 'Service', 'qa-console').metadata.annotations).toEqual({ 'traefik.ingress.kubernetes.io/service.serversscheme': 'https' })
  })

  // Chart 0.1.3: a MetalLB L2 address with a NetworkPolicy needs the client address (Local); the default stays as before.
  it('sets externalTrafficPolicy on the Console Service only when asked, and only for LoadBalancer or NodePort', () => {
    const policies = (docs: Doc[]) => byKind(docs, 'Service').filter((svc: K8s) => svc.spec.externalTrafficPolicy)
      .map((svc: K8s) => [svc.metadata.name, svc.spec.externalTrafficPolicy])
    expect(policies(render([], [observerImage]))).toEqual([])
    expect(policies(render(modes.bundled, [...registration, 'registration.outbound.service.type=LoadBalancer', 'service.type=LoadBalancer']))).toEqual([])
    // The receiver Service is untouched: only the Console Service gets the policy.
    expect(policies(render(modes.bundled, [...registration, 'registration.outbound.service.type=LoadBalancer', 'service.type=LoadBalancer',
      'service.externalTrafficPolicy=Local']))).toEqual([['qa-console', 'Local']])
    expect(policies(render([], [observerImage, 'service.type=NodePort', 'service.externalTrafficPolicy=Cluster']))).toEqual([['qa-console', 'Cluster']])
    expect(renderFails([], [observerImage, 'service.externalTrafficPolicy=Local'])).toMatch(/requires service.type LoadBalancer or NodePort/)
    expect(renderFails([], [observerImage, 'service.type=LoadBalancer', 'service.externalTrafficPolicy=local'])).toMatch(/must be Cluster or Local/)
  })

  it('uses operator-managed PostgreSQL Secrets (e.g. CloudNativePG superuser and CA) as they are, or the single Secret', () => {
    const cnpg = ['postgresql.external.existingSecret=', 'postgresql.external.adminSecret=db-superuser', 'postgresql.external.caSecret=db-ca']
    const docs = render(modes.external, cnpg)
    const env = migrateContainer(docs).env
    expect(env).toContainEqual({ name: 'PGUSER', valueFrom: { secretKeyRef: { name: 'db-superuser', key: 'username' } } })
    expect(env).toContainEqual({ name: 'PGPASSWORD', valueFrom: { secretKeyRef: { name: 'db-superuser', key: 'password' } } })
    const sources = one(docs, 'Deployment', 'qa-console').spec.template.spec.volumes.find((v: K8s) => v.name === 'postgres').projected.sources
    expect(sources).toContainEqual({ secret: { name: 'db-ca', items: [{ key: 'ca.crt', path: 'ca.pem' }] } })
    const keys = render(modes.external, [...cnpg, 'postgresql.external.adminUsernameKey=user', 'postgresql.external.caKey=root.crt'])
    expect(migrateContainer(keys).env).toContainEqual({ name: 'PGUSER', valueFrom: { secretKeyRef: { name: 'db-superuser', key: 'user' } } })
    expect(JSON.stringify(one(keys, 'Deployment', 'qa-console').spec.template.spec.volumes)).toContain('"key":"root.crt","path":"ca.pem"')
    // The single-Secret form is unchanged.
    const single = render(modes.external)
    expect(migrateContainer(single).env).toContainEqual({ name: 'PGUSER', valueFrom: { secretKeyRef: { name: 'console-postgres-admin', key: 'admin-username' } } })
    expect(JSON.stringify(one(single, 'Deployment', 'qa-console').spec.template.spec.volumes)).toContain('"name":"console-postgres-admin","items":[{"key":"ca.pem","path":"ca.pem"}]')
    expect(renderFails(modes.external, ['postgresql.external.adminSecret=db-superuser', 'postgresql.external.caSecret=db-ca'])).toMatch(/not both/)
    expect(renderFails(modes.external, ['postgresql.external.existingSecret=', 'postgresql.external.adminSecret=db-superuser'])).toMatch(/is required in external mode/)
    expect(renderFails(modes.external, [...cnpg, 'postgresql.external.caKey=a/b'])).toMatch(/caKey must be a Secret key name/)
  })

  it('renders a PodDisruptionBudget for several replicas and refuses one that blocks every voluntary eviction', () => {
    // Several replicas run without Console-managed Native Access (UAM-3a M1).
    const many = (sets: string[]) => sets.length ? [...sets, 'nativeAccess.consoleManaged=false'] : sets
    const pdb = (sets: string[]) => byKind(render(modes.bundled, many(sets)), 'PodDisruptionBudget').map((doc: K8s) => doc.spec)
    const selector = { matchLabels: { 'app.kubernetes.io/name': 'openkubes-console', 'app.kubernetes.io/instance': 'qa', 'app.kubernetes.io/component': 'console' } }
    expect(pdb([])).toEqual([])
    expect(pdb(['replicaCount=2'])).toEqual([{ minAvailable: 1, selector }])
    expect(pdb(['replicaCount=3', 'podDisruptionBudget.minAvailable=2'])).toEqual([{ minAvailable: 2, selector }])
    expect(pdb(['replicaCount=3', 'podDisruptionBudget.maxUnavailable=1'])).toEqual([{ maxUnavailable: 1, selector }])
    expect(pdb(['replicaCount=3', 'podDisruptionBudget.enabled=false', 'podDisruptionBudget.minAvailable=5'])).toEqual([])
    expect(one(render(modes.bundled, many(['replicaCount=3', 'podDisruptionBudget.minAvailable=2'])), 'Deployment', 'qa-console').spec.replicas).toBe(3)
    expect(renderFails(modes.bundled, many(['replicaCount=2', 'podDisruptionBudget.minAvailable=2']))).toMatch(/minAvailable \(2\) must be lower than replicaCount \(2\).*at least 3/)
    expect(renderFails(modes.bundled, ['podDisruptionBudget.minAvailable=2'])).toMatch(/lower than replicaCount \(1\)/)
    expect(renderFails(modes.bundled, many(['replicaCount=3', 'podDisruptionBudget.maxUnavailable=3']))).toMatch(/maxUnavailable \(3\) must be lower/)
    expect(renderFails(modes.bundled, many(['replicaCount=3', 'podDisruptionBudget.minAvailable=1', 'podDisruptionBudget.maxUnavailable=1']))).toMatch(/not both/)
    expect(renderFails(modes.bundled, many(['replicaCount=3', 'podDisruptionBudget.minAvailable=50%']))).toMatch(/percentages are not supported/)
    expect(renderFails(modes.bundled, many(['replicaCount=3', 'podDisruptionBudget.minAvailable=0']))).toMatch(/at least 1/)
    expect(renderFails(modes.bundled, many(['replicaCount=1.5']))).toMatch(/whole number/)
  })

  it('keeps native access and OKAI on one replica, and on one process during upgrades (Recreate)', () => {
    expect(renderFails(modes.bundled, [...registration, 'accessProfiles.existingSecret=console-access', 'replicaCount=3',
      'podDisruptionBudget.minAvailable=2'])).toMatch(/Native access \(accessProfiles\) requires replicaCount: 1/)
    expect(renderFails(modes.bundled, ['okai.enabled=true', 'replicaCount=2'])).toMatch(/OKAI requires one replica/)
    // Native access: a surge pod would run a second issuer and writer next to the old one, so the old pod stops first.
    const native = render(modes.bundled, [...registration, 'accessProfiles.existingSecret=console-access'])
    const deployment = one(native, 'Deployment', 'qa-console')
    expect(deployment.spec.replicas).toBe(1)
    expect(deployment.spec.strategy).toEqual({ type: 'Recreate' })
    expect(byKind(native, 'PodDisruptionBudget')).toEqual([])
    // UAM-3a (independent qualification M1): Console-managed Native Access (Local identity, the default) is one
    // process too; several replicas need it off, and then keep the zero-downtime rolling update.
    const rolling = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
    const managed = one(render(modes.bundled, registration), 'Deployment', 'qa-console')
    expect(managed.spec.strategy).toEqual({ type: 'Recreate' })
    expect(JSON.stringify(managed.spec.template.spec.containers)).not.toContain('OK_CONSOLE_NATIVE_MANAGED')
    expect(renderFails(modes.bundled, ['replicaCount=2', 'podDisruptionBudget.minAvailable=1'])).toMatch(/Console-managed Native Access needs replicaCount: 1/)
    // Scaled to zero stays possible (N4); the runtime switch is set only through the value (N5).
    expect(one(render(modes.bundled, ['replicaCount=0']), 'Deployment', 'qa-console').spec.replicas).toBe(0)
    expect(renderFails(modes.bundled, ['console.extraEnv[0].name=OK_CONSOLE_NATIVE_MANAGED', 'console.extraEnv[0].value=true'])).toMatch(/Use nativeAccess.consoleManaged/)
    const off = one(render(modes.bundled, [...registration, 'nativeAccess.consoleManaged=false']), 'Deployment', 'qa-console')
    expect(off.spec.strategy).toEqual(rolling)
    expect(JSON.stringify(off.spec.template.spec.containers)).toContain('{"name":"OK_CONSOLE_NATIVE_MANAGED","value":"false"}')
    expect(one(render(modes.external, ['replicaCount=3', 'podDisruptionBudget.minAvailable=2', 'nativeAccess.consoleManaged=false']), 'Deployment', 'qa-console').spec.strategy).toEqual(rolling)
    // Without Local identity there is nothing Console-managed: rolling update as before.
    expect(one(render([], [observerImage, 'identity.local.enabled=false']), 'Deployment', 'qa-console').spec.strategy).toEqual(rolling)
  })
})
