// @vitest-environment node

import { execFile, execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execute = promisify(execFile)
const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8')
const overlay = './overlays/ok-shared-live'
// Recovery overlays deliberately inherit this placement. Worker replacement requires updating the allowlist in ok-shared-live.
const consoleAffinity = {
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: [{
        matchExpressions: [{
          key: 'kubernetes.io/hostname',
          operator: 'In',
          values: ['ok-shared-workers-tkrlw-9gs5z'],
        }],
      }],
    },
  },
}
type RenderedObject = {
  kind: string
  metadata: { name: string }
  spec: { template: { spec: {
    affinity?: unknown
    containers: Array<{ name: string; env: Array<{ name: string; value?: string }> }>
  } } }
}

const yamlToJson = (manifest: string) => JSON.parse(execFileSync('python3', [
  '-c',
  'import json, sys, yaml; json.dump([item for item in yaml.safe_load_all(sys.stdin) if item is not None], sys.stdout)',
], { input: manifest, encoding: 'utf8' }))

describe('OK-172 ok-shared live slice invariants', () => {
  it('matches the live Console placement, env order and observations.json', async () => {
    const { stdout } = await execute('kubectl', ['kustomize', new URL(overlay, import.meta.url).pathname])
    const resources = yamlToJson(stdout) as Array<RenderedObject & { data?: Record<string, string> }>
    const console = resources.find((o) => o.kind === 'Deployment' && o.metadata.name === 'ok-console')
    const pod = console?.spec.template.spec
    const env = pod?.containers.find((container) => container.name === 'console')?.env
    const observations = resources.find((o) => o.kind === 'ConfigMap' && o.metadata.name === 'observed-state-producer-cluster-observations')?.data?.['observations.json']
    // fixtures/ok170-live-exit/console-env.json mirrors the live Console env (readback 2026-12-13 after the OK-170 rollout)
    const liveEnv = JSON.parse(await read('./fixtures/ok170-live-exit/console-env.json'))
    const liveObservations = await read('./fixtures/ok170-live-exit/observations.json')

    expect(pod?.affinity, 'Console pod affinity').toStrictEqual(consoleAffinity)
    expect(env?.at(-1)?.name, 'last Console env entry').toBe('OK_CONSOLE_DRY_RUN_URL')
    expect.soft(env, 'ordered Console environment').toStrictEqual(liveEnv)
    // Preserve the historical readback and require the RC.47 correction to omit only the legacy overrides.
    const expectedObservations = liveObservations.replace(/^ +"revision": "nodes:[234]-ready",\n/gm, '')
    expect(observations, 'observations.json bytes').toBe(expectedObservations)
  }, 15_000)

  it('renders only immutable accepted candidates without credential objects or placeholders', async () => {
    const { stdout } = await execute('kubectl', ['kustomize', new URL(overlay, import.meta.url).pathname])
    expect(stdout).toContain('ghcr.io/openkubes/ok-console@sha256:3cbeba75b7e070109fe18d0b2a73609d08b0bb5b7a7b3ee72e43c9ba1154e632')
    expect(stdout).toContain('ghcr.io/openkubes/observed-state-producer@sha256:de83ba15a614bc9c6fd4a9046d4855450e4bef90c0e0a6851f841cf4fadf0c0c')
    expect(stdout).not.toMatch(/REPLACE_|\.invalid|sha256:0{64}|image: .+:latest/)
    expect(stdout).not.toMatch(/^kind: Secret$/m)
    expect(stdout).toContain('value: hosting-cluster')
    expect(stdout).toContain('value: breakglass')
    expect(stdout).toContain('value: "true"')
    expect(stdout).toContain('value: openkubes')
  }, 15_000)

  it.each([
    ['ok-shared-live', 29],
    ['ok-shared-breakglass', 29],
    ['ok-shared-bootstrap-recovery', 29],
  ])('%s preserves Console placement, keeps the dry-run runner URL last and allows its egress (D6)', async (name, envLength) => {
    const { stdout } = await execute('kubectl', ['kustomize', new URL(`./overlays/${name}`, import.meta.url).pathname])
    const console = (yamlToJson(stdout) as RenderedObject[]).filter((o) => o.kind === 'Deployment' && o.metadata.name === 'ok-console')
    expect(console).toHaveLength(1)
    const pod = console[0].spec.template.spec
    expect(pod.affinity, 'Console pod affinity').toStrictEqual(consoleAffinity)
    const env = pod.containers[0].env
    const dryRunUrls = env.filter((e) => e.name === 'OK_CONSOLE_DRY_RUN_URL')
    expect.soft(env, 'Console env entries').toHaveLength(envLength)
    expect.soft(dryRunUrls, 'OK_CONSOLE_DRY_RUN_URL entries').toHaveLength(1)
    expect(dryRunUrls[0]).toEqual({
      name: 'OK_CONSOLE_DRY_RUN_URL', value: 'http://ok147-console-dry-run.openkubes-system.svc.cluster.local:8790',
    })
    expect(env.at(-1)?.name).toBe('OK_CONSOLE_DRY_RUN_URL')
    expect(env.some((e) => e.name === 'OK_CONSOLE_DEPLOYMENT_POLICY')).toBe(false)
    const egress = (yamlToJson(stdout) as Array<{ kind: string; metadata: { name: string }; spec: { egress?: Array<{ to?: Array<Record<string, { matchLabels?: Record<string, string> }>>; ports?: Array<{ protocol: string; port: number }> }> } }>)
      .filter((o) => o.kind === 'NetworkPolicy' && o.metadata.name === 'ok-console-live-egress')
    expect(egress).toHaveLength(1)
    expect(egress[0].spec.egress?.some((rule) => rule.to?.some((peer) => peer.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === 'openkubes-system'
      && peer.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'ok147-console-dry-run')
      && rule.ports?.length === 1 && rule.ports[0].protocol === 'TCP' && rule.ports[0].port === 8790)).toBe(true)
  }, 15_000)

  it('grants the producer only its bounded hosting-cluster reads', async () => {
    const rbac = await read(`${overlay}/producer-rbac.yaml`)
    expect(rbac).toContain('resources: ["nodes"]')
    expect(rbac).toContain('verbs: ["get", "list"]')
    expect(rbac).toContain('nonResourceURLs: ["/version"]')
    expect(rbac).toContain('resourceNames: ["ok-console", "observed-state-producer"]')
    expect(rbac).not.toMatch(/secrets|pods|exec|logs|create|update|patch|delete|impersonate/)
    expect(rbac).not.toMatch(/crossplane|kubevirt|cluster\.x-k8s/i)
  })

  it('uses separate server/client identities and the exact SPIFFE client URI', async () => {
    const certificates = await read(`${overlay}/certificates.yaml`)
    const producer = await read(`${overlay}/producer-deployment.yaml`)
    expect(certificates).toContain('observed-state-producer.openkubes-console.svc')
    expect(certificates).toContain('spiffe://openkubes.io/ns/openkubes-console/sa/ok-console')
    expect(certificates).toContain('- client auth')
    expect(certificates).toContain('- server auth')
    expect(producer).toContain('value: spiffe://openkubes.io/ns/openkubes-console/sa/ok-console')
    expect(producer).toContain('path: client-ca.crt')
    expect(producer).toContain('defaultMode: 288')
  })

  it('renders a dedicated namespaced serving issuer chain for the Helm observer', () => {
    const rendered = execFileSync('kubectl', ['kustomize', new URL(overlay, import.meta.url).pathname], { encoding: 'utf8' })
    const resources = yamlToJson(rendered) as Array<{
      apiVersion: string; kind: string; metadata: { name: string; namespace: string }; spec: Record<string, unknown>
    }>
    const find = (kind: string, name: string) => {
      const matches = resources.filter((resource) => resource.kind === kind && resource.metadata.name === name)
      expect(matches).toHaveLength(1)
      expect(matches[0]).toMatchObject({ apiVersion: 'cert-manager.io/v1', metadata: { namespace: 'openkubes-console' } })
      return matches[0].spec
    }
    const issuerRef = (name: string) => ({ name, kind: 'Issuer', group: 'cert-manager.io' })
    expect(find('Issuer', 'ok-observer-serving-selfsigned')).toEqual({ selfSigned: {} })
    expect(find('Certificate', 'ok-observer-serving-ca')).toEqual({
      commonName: 'OpenKubes ok-shared Observer Serving CA', isCA: true,
      issuerRef: issuerRef('ok-observer-serving-selfsigned'), secretName: 'ok-observer-serving-ca',
      duration: '43800h', renewBefore: '8760h', privateKey: { algorithm: 'ECDSA', size: 256, rotationPolicy: 'Never' },
      usages: ['cert sign', 'crl sign'],
    })
    expect(find('Issuer', 'ok-observer-serving')).toEqual({ ca: { secretName: 'ok-observer-serving-ca' } })
    expect(find('Certificate', 'openkubes-observer-serving')).toEqual({
      issuerRef: issuerRef('ok-observer-serving'), secretName: 'openkubes-observer-serving-tls',
      secretTemplate: { labels: { 'app.kubernetes.io/name': 'openkubes-observer', 'app.kubernetes.io/component': 'serving-tls', 'app.kubernetes.io/part-of': 'openkubes' } },
      dnsNames: ['openkubes-observer.openkubes-console.svc'], usages: ['server auth', 'digital signature'],
      duration: '720h', renewBefore: '240h', privateKey: { algorithm: 'ECDSA', size: 256, rotationPolicy: 'Always' },
    })
    expect(resources.some(({ kind, metadata }) => kind === 'Deployment' && metadata.name === 'openkubes-observer')).toBe(false)
    expect(resources.some(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === 'ok223-shared-primary-pin')).toBe(false)
  })

  it('mounts the reviewed tenant ownership allocation into the producer', () => {
    const rendered = execFileSync('kubectl', ['kustomize', new URL(overlay, import.meta.url).pathname], { encoding: 'utf8' })
    const resources = yamlToJson(rendered) as Array<{
      kind?: string
      metadata?: { name?: string }
      data?: Record<string, string>
      spec?: { template?: { spec?: {
        containers?: Array<{
          name?: string
          env?: Array<{ name?: string, value?: string }>
          volumeMounts?: Array<{ name?: string, mountPath?: string, readOnly?: boolean }>
        }>
        volumes?: Array<{ name?: string, configMap?: { name?: string, defaultMode?: number } }>
      } } }
    }>
    const ownership = resources.find((resource) => resource.kind === 'ConfigMap' && resource.metadata?.name === 'observed-state-producer-ownership')
    const deployment = resources.find((resource) => resource.kind === 'Deployment' && resource.metadata?.name === 'observed-state-producer')
    const producer = deployment?.spec?.template?.spec?.containers?.find((container) => container.name === 'producer')

    expect(ownership?.data?.['ownership.json']).toBe('{"tenants":{"management/ok-mgmt":"platform","hosting/ok-shared":"platform","external/ok-ai":"platform","external/ok-infra":"platform"}}\n')
    expect(producer?.env).toContainEqual({
      name: 'OK_OBSERVER_OWNERSHIP_FILE',
      value: '/var/run/config/openkubes/ownership/ownership.json',
    })
    expect(producer?.volumeMounts).toContainEqual({
      name: 'ownership',
      mountPath: '/var/run/config/openkubes/ownership',
      readOnly: true,
    })
    expect(deployment?.spec?.template?.spec?.volumes).toContainEqual({
      name: 'ownership',
      configMap: {
        name: 'observed-state-producer-ownership',
        defaultMode: 288,
      },
    })
  })

  it('pins PostgreSQL and initializes the session, OIDC and bootstrap relations', async () => {
    const cluster = await read(`${overlay}/postgres-cluster.yaml`)
    const migrations = await read(`${overlay}/postgres-migrations.yaml`)
    expect(cluster).toContain('ghcr.io/cloudnative-pg/postgresql:16.10-system-trixie@sha256:26e146bc71ebfc2a3937f729a15161a7fb6cd7c8a0b0007ad60cb53d2371b3fc')
    expect(cluster).toContain('storageClass: local-path')
    expect(cluster).toContain('001_console_sessions.sql')
    expect(cluster).toContain('002_oidc_transactions.sql')
    expect(cluster).toContain('003_local_access_throttle.sql')
    expect(cluster).toContain('004_local_access_audit.sql')
    expect(cluster).toContain('005_authentication_audit.sql')
    expect(migrations).toContain('CREATE TABLE IF NOT EXISTS ok_console.sessions')
    expect(migrations).toContain('CREATE TABLE IF NOT EXISTS ok_console.oidc_transactions')
    expect(migrations).toContain('CREATE TABLE IF NOT EXISTS ok_console.local_access_throttle')
    expect(migrations).toContain('CREATE TABLE IF NOT EXISTS ok_console.local_access_audit')
    expect(migrations).toContain('CREATE TABLE IF NOT EXISTS ok_console.authentication_audit')
    expect(migrations).toContain('GRANT USAGE, CREATE ON SCHEMA ok_console TO ok_console')
    expect(migrations).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ok_console.sessions TO ok_console')
    expect(migrations).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ok_console.local_access_throttle TO ok_console')
    expect(migrations).toContain('GRANT INSERT ON TABLE ok_console.local_access_audit TO ok_console')
    expect(migrations).not.toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ok_console.local_access_audit')
    expect(migrations).toContain('GRANT INSERT ON TABLE ok_console.authentication_audit TO ok_console')
    expect(migrations).toContain('006_live_authentication_audit.sql')
  })

  it('runs the pinned idempotent migrations before the console starts', () => {
    const rendered = execFileSync('kubectl', ['kustomize', new URL(overlay, import.meta.url).pathname], { encoding: 'utf8' })
    const resources = yamlToJson(rendered) as Array<{
      kind?: string
      metadata?: { name?: string }
      spec?: { template?: { spec?: {
        initContainers?: Array<{
          name?: string
          image?: string
          command?: string[]
          args?: string[]
          securityContext?: { allowPrivilegeEscalation?: boolean, capabilities?: { drop?: string[] } }
          env?: Array<{ name?: string, valueFrom?: { secretKeyRef?: { name?: string, key?: string } } }>
          volumeMounts?: Array<{ name?: string, mountPath?: string, readOnly?: boolean }>
        }>
        volumes?: Array<{ name?: string, configMap?: { name?: string } }>
      } } }
    }>
    const deployment = resources.find((resource) => resource.kind === 'Deployment' && resource.metadata?.name === 'ok-console')
    const spec = deployment?.spec?.template?.spec
    const migration = spec?.initContainers?.find((container) => container.name === 'postgres-migrations')

    expect(migration?.image).toBe('ghcr.io/cloudnative-pg/postgresql:16.10-system-trixie@sha256:26e146bc71ebfc2a3937f729a15161a7fb6cd7c8a0b0007ad60cb53d2371b3fc')
    expect(migration?.command).toEqual(['/bin/sh', '-ec'])
    expect(migration?.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(migration?.args?.[0]).toContain('psql "$PGURI" -v ON_ERROR_STOP=1 -f "$migration"')
    expect(migration?.env).toContainEqual({
      name: 'PGURI',
      valueFrom: { secretKeyRef: { name: 'ok-console-db-app', key: 'uri' } },
    })
    expect(migration?.volumeMounts).toContainEqual({ name: 'migrations', mountPath: '/migrations', readOnly: true })
    expect(spec?.volumes).toContainEqual({ name: 'migrations', configMap: { name: 'ok-console-postgres-migrations' } })
  })

  it('permits only reviewed ingress, DNS, database, producer and API-server flows', async () => {
    const policies = await read(`${overlay}/network-policies.yaml`)
    expect(policies).toContain('name: ok-console-preview-ingress')
    expect(policies).toContain('app.kubernetes.io/instance: traefik-ingress')
    expect(policies).toContain('k8s-app: kube-dns')
    expect(policies).toContain('cnpg.io/cluster: ok-console-db')
    expect(policies).toContain('kubernetes.io/metadata.name: cnpg-system')
    expect(policies).toContain('app.kubernetes.io/name: cloudnative-pg')
    expect(policies).toContain('port: 8000')
    expect(policies).toContain('kind: CiliumNetworkPolicy')
    expect(policies).toContain('- kube-apiserver')
    expect(policies).not.toMatch(/0\.0\.0\.0\/0|::\/0/)
  })

  it('keeps credential generation gated, TTY-only and out of command arguments', async () => {
    const provisioner = await read('./provision-ok-shared-bootstrap.mjs')
    expect(provisioner).toContain("OK_CONSOLE_APPLY_BOOTSTRAP !== 'true'")
    expect(provisioner).toContain('requires an interactive TTY')
    expect(provisioner).toContain('scrypt(password, salt, 32, kdf)')
    expect(provisioner).toContain("'--field-manager=ok-172-bootstrap', '-f', '-'")
    expect(provisioner).not.toContain('--from-literal')
    expect(provisioner).not.toMatch(/console\.log\((password|envelopeKey|pepper|verifier)\)/)
  })

  it('defaults to render-only and verifies context, ownership, dry-run and deny-side RBAC', async () => {
    const verifier = await read('./verify-ok-shared-live.sh')
    expect(verifier).toContain('ok-shared-admin@ok-shared')
    expect(verifier).toContain('openkubes.io/managed-by=ok-170')
    expect(verifier).toContain('OK_CONSOLE_APPLY_LIVE:-false')
    expect(verifier).toContain('--dry-run=server')
    expect(verifier).toContain('--force-conflicts')
    expect(verifier).toContain('auth can-i get secrets')
    expect(verifier).toContain('auth can-i create deployments')
    expect(verifier).toContain('expected contract-level 403')
    expect(verifier).not.toMatch(/kubectl delete|BEGIN PRIVATE KEY/)
  })
})
