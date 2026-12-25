// @vitest-environment node
// Renders deploy/helm/openkubes-console with both PostgreSQL modes and checks its security properties.

import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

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
const pods = (docs: Doc[]) => docs.filter((doc) => ['Deployment', 'StatefulSet', 'Job'].includes(doc.kind))
  .map((doc) => ({ name: `${doc.kind}/${doc.metadata.name}`, spec: doc.spec.template.spec, labels: doc.spec.template.metadata.labels }))
const containers = (spec: K8s) => [...(spec.initContainers ?? []), ...spec.containers]

const modes = { bundled: ['bundled-values.yaml'], external: ['external-values.yaml'] }

describe.skipIf(!helmAvailable)('openkubes-console Helm chart', () => {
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
      expect(byKind(docs, 'Secret').map((item) => item.metadata.name).sort()).toEqual(['qa-console-database', 'qa-generated', 'qa-tls'])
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
      const job = one(docs, 'Job', 'qa-migrations').spec.template.spec.containers[0]
      const env = Object.fromEntries(job.env.map((item: K8s) => [item.name, item]))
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
      .toEqual(['console', 'migrations'])
  })

  it('migrates with the okdev SQL and the identical least-privilege roles, as a Helm hook', () => {
    const okdevRoles = /psql_admin -v pw="\$\(cat "\$STATE\/pg-runtime"\)" >\/dev\/null <<'SQL'\n([\s\S]*?)\nSQL/.exec(readFileSync(okdev, 'utf8'))?.[1]
    expect(okdevRoles).toBeTruthy()
    expect(readFileSync(`${chart}/files/runtime-roles.sql`, 'utf8')).toBe(`${okdevRoles}\n`)
    const job = one(render(modes.bundled), 'Job', 'qa-migrations')
    expect(job.metadata.annotations).toMatchObject({ 'helm.sh/hook': 'post-install,pre-upgrade' })
    const [sql] = job.spec.template.spec.initContainers
    expect(sql.args.join(' ')).toContain('/app/bff/security/postgres')
    const roles = job.spec.template.spec.containers[0].env.find((item: K8s) => item.name === 'OKC_ROLES_SQL').value
    expect(roles).not.toMatch(/okdev_/)
    expect(roles).toContain('GRANT SELECT, INSERT, UPDATE ON ok_identity.accounts TO ok_console_runtime;')
    expect(roles).toContain("PASSWORD :'pw'")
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
    const console = one(render(modes.bundled), 'Deployment', 'qa-console').spec.template.spec.containers[0]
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

  it('fails closed on missing or unsafe settings', () => {
    expect(renderFails(['bundled-values.yaml'], ['console.origin='])).toMatch(/console.origin is required/)
    expect(renderFails(['bundled-values.yaml'], ['console.origin=http://console.example.test'])).toMatch(/exact HTTPS origin/)
    expect(renderFails(['bundled-values.yaml'], ['image.tag='])).toMatch(/image.digest or image.tag is required/)
    expect(renderFails(['bundled-values.yaml'], ['postgresql.mode=sqlite'])).toMatch(/bundled or external/)
    expect(renderFails(['external-values.yaml'], ['postgresql.external.existingSecret='])).toMatch(/existingSecret is required/)
    expect(renderFails(['bundled-values.yaml'], ['producer.enabled=true'])).toMatch(/clientTlsSecret is required/)
    expect(renderFails(['bundled-values.yaml'], ['producer.enabled=true', 'producer.clientTlsSecret=x'])).toMatch(/environmentId is required/)
  })
})
