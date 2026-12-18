import { isIP } from 'node:net'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const workerName = 'ok258-target-worker'
const consoleName = 'ok258-console'
const volume = (name, secretName, optional = false) => ({ name, secret: { secretName, defaultMode: 288, optional } })
const mount = (name, mountPath) => ({ name, mountPath, readOnly: true })
const envList = values => Object.entries(values).map(([name,value]) => ({ name, value }))
const match = name => ({ 'app.kubernetes.io/name': name })
const peers = labels => ({ podSelector: { matchLabels: labels } })
const tcp = port => ({ protocol: 'TCP', port })
const service = (namespace, name, ports) => ({ apiVersion: 'v1', kind: 'Service', metadata: { namespace, name },
  spec: { selector: match(name), ports: ports.map(([name,port]) => ({ name, port, targetPort: port, protocol: 'TCP' })) } })
const policy = (namespace, name, selector, direction, rules) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
  metadata: { namespace, name: `${name}-${direction.toLowerCase()}` },
  spec: { podSelector: { matchLabels: selector }, policyTypes: [direction], [direction.toLowerCase()]: rules } })

export function renderDevCandidate(baseline, settings) {
  const { namespace } = baseline.metadata
  const { image, consoleOrigin, gatewayOrigin, operatorPin, consoleClientPin, targetCidr, targetPort,
    ingressSelector, databaseSelector, databasePort = 5432, producerSelector, producerPort = 8443, oidcEgress, oidcClientId,
    epoch, gatewayEnabled = false, assurance = 'client-cert' } = settings
  // password-single-operator drops the browser client certificate (operatorPin / operator CA); the
  // Console-to-worker mTLS pin (consoleClientPin) is a separate identity and is kept in both modes.
  const passwordAssurance = assurance === 'password-single-operator'
  const [targetIp, prefix] = (targetCidr ?? '').split('/')
  const exactCidr = isIP(targetIp) === 4 ? prefix === '32' : isIP(targetIp) === 6 && prefix === '128'
  const console = structuredClone(baseline.spec.template.spec.containers.find(container => container.name === 'console'))
  const pod = structuredClone(baseline.spec.template.spec)
  if (!namespace || !console || !image || !epoch || !databaseSelector || !producerSelector || typeof gatewayEnabled !== 'boolean' ||
      (assurance !== 'client-cert' && assurance !== 'password-single-operator') ||
      !/^https:\/\//.test(consoleOrigin) || !/^https:\/\//.test(gatewayOrigin) || consoleOrigin === gatewayOrigin ||
      (!passwordAssurance && !/^[a-f0-9]{64}$/.test(operatorPin)) || (gatewayEnabled &&
      (!/^[a-f0-9]{64}$/.test(consoleClientPin) || !exactCidr ||
       !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535))) {
    throw new Error('Provide a private candidate origin, pinned peer identities and a single target IPv4 or IPv6 host.')
  }

  const root = '/run/ok258'
  const workerUrl = `https://${workerName}.${namespace}.svc:8792`
  const inherited = name => console.env?.find(entry => entry.name === name)?.value
  const canonicalEpoch = inherited('OK_CONSOLE_SESSION_EPOCH')?.trim()
  const validEpoch = /^[a-zA-Z0-9._-]{1,128}$/
  if (typeof epoch !== 'string' || !validEpoch.test(epoch) || !validEpoch.test(canonicalEpoch ?? '') || epoch === canonicalEpoch) {
    throw new Error('Review a distinct session epoch for the Kubernetes DEV candidate.')
  }
  if (inherited('OK_CONSOLE_OIDC_ENABLED') === 'true' &&
      (!/^[a-zA-Z0-9._-]{1,128}$/.test(oidcClientId ?? '') || oidcClientId === inherited('OK_CONSOLE_OIDC_CLIENT_ID'))) {
    throw new Error('Review a distinct OIDC client for the Kubernetes DEV candidate.')
  }
  const mounts = console.volumeMounts ?? []
  const mountFor = path => mounts.find(item => path === item.mountPath || path?.startsWith(item.mountPath + '/'))
  const canonicalFiles = ['OK_CONSOLE_POSTGRES_URL_FILE', 'OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE', 'OK_CONSOLE_OIDC_CLIENT_SECRET_FILE',
    'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE', 'OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE',
    'OK_CONSOLE_LOCAL_TLS_CERT_FILE', 'OK_CONSOLE_LOCAL_TLS_KEY_FILE']
  const canonicalMounts = new Set(canonicalFiles.map(name => mountFor(inherited(name))?.name).filter(Boolean))
  const unusedEnv = [...canonicalFiles, 'OK_CONSOLE_DRY_RUN_URL', 'OK_CONSOLE_KUBECONFIG_PROFILES_FILE',
    'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE', 'OK_CONSOLE_OIDC_CLIENT_ID']
  const consoleEnv = {
    OK_CONSOLE_PROFILE: 'ok-kubernetes-dev',
    OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true',
    OK_CONSOLE_ORIGIN: consoleOrigin,
    OK_CONSOLE_SESSION_EPOCH: epoch,
    OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'ok258',
    OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: root + '/auth/keys.json',
    OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled',
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: root + '/auth/pepper',
    OK_CONSOLE_POSTGRES_URL_FILE: root + '/postgres/url',
    OK_CONSOLE_POSTGRES_CA_FILE: root + '/postgres/ca.crt',
    OK_CONSOLE_K8S_DEV_CONSOLE_TLS_CERT_FILE: root + '/console-tls/tls.crt',
    OK_CONSOLE_K8S_DEV_CONSOLE_TLS_KEY_FILE: root + '/console-tls/tls.key',
    ...(passwordAssurance
      ? { OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: 'password-single-operator', OK_CONSOLE_LOCAL_SINGLE_OPERATOR: 'true' }
      : { OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE: root + '/operator/ca.crt', OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256: operatorPin }),
    ...(oidcClientId ? {
      OK_CONSOLE_OIDC_CLIENT_ID: oidcClientId,
      OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: root + '/auth/oidc-client-secret',
      OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: root + '/auth/oidc-subjects.json',
    } : {}),
    ...(gatewayEnabled ? {
      OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE: root + '/profile/profile.json',
      OK_CONSOLE_LOCAL_GATEWAY_CA_FILE: root + '/browser-tls/ca.crt',
      OK_CONSOLE_LOCAL_GATEWAY_TLS_CERT_FILE: root + '/browser-tls/tls.crt',
      OK_CONSOLE_LOCAL_GATEWAY_TLS_KEY_FILE: root + '/browser-tls/tls.key',
      OK_CONSOLE_LOCAL_GATEWAY_ORIGIN: gatewayOrigin,
      OK_CONSOLE_LOCAL_GATEWAY_PORT: '8791',
      OK_CONSOLE_GATEWAY_WORKER_URL: workerUrl,
      OK_CONSOLE_GATEWAY_WORKER_CA_FILE: root + '/worker-client/ca.crt',
      OK_CONSOLE_GATEWAY_WORKER_CLIENT_CERT_FILE: root + '/worker-client/tls.crt',
      OK_CONSOLE_GATEWAY_WORKER_CLIENT_KEY_FILE: root + '/worker-client/tls.key',
    } : {}),
  }
  if (console.env?.some(entry => !unusedEnv.includes(entry.name) && !Object.hasOwn(consoleEnv, entry.name) &&
      canonicalMounts.has(mountFor(entry.value)?.name))) {
    throw new Error('Review baseline volumes that share canonical credentials with other configuration.')
  }
  console.image = image
  console.env = [...(console.env ?? []).filter(entry => !Object.hasOwn(consoleEnv, entry.name) &&
    !unusedEnv.includes(entry.name) &&
    !entry.name.startsWith('OK_CONSOLE_LOCAL_GATEWAY_') && !entry.name.startsWith('OK_CONSOLE_GATEWAY_WORKER_')), ...envList(consoleEnv)]
  console.ports = [...(console.ports ?? []).filter(port => port.containerPort !== 8791),
    ...(gatewayEnabled ? [{ name: 'gateway', containerPort: 8791 }] : [])]
  console.volumeMounts = [...mounts.filter(item => !canonicalMounts.has(item.name)), mount('ok258-postgres', root + '/postgres'),
    mount('ok258-console-auth', root + '/auth'),
    ...(passwordAssurance ? [] : [mount('ok258-operator', root + '/operator')]), mount('ok258-console-tls', root + '/console-tls'),
    ...(gatewayEnabled ? [mount('ok258-profile', root + '/profile'), mount('ok258-browser-tls', root + '/browser-tls'),
      mount('ok258-worker-client', root + '/worker-client')] : [])]
  pod.containers = [console]
  pod.automountServiceAccountToken = false
  delete pod.initContainers // Run the existing owner-run migration step before admitting the candidate.
  const usedVolumes = new Set(console.volumeMounts.map(item => item.name))
  pod.volumes = [...(pod.volumes ?? []).filter(item => usedVolumes.has(item.name)),
    volume('ok258-postgres', 'ok258-postgres'), volume('ok258-console-auth', 'ok258-console-auth'),
    ...(passwordAssurance ? [] : [volume('ok258-operator', 'ok258-operator-ca')]),
    volume('ok258-console-tls', 'ok258-console-tls'), ...(gatewayEnabled ? [volume('ok258-profile', 'ok258-access-profile', true),
      volume('ok258-browser-tls', 'ok258-browser-tls', true), volume('ok258-worker-client', 'ok258-worker-client', true)] : [])]
  const consoleResources = [
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { namespace, name: consoleName },
      spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: match(consoleName) },
        template: { metadata: { labels: match(consoleName) }, spec: pod } } },
    service(namespace, consoleName, [['https', 8787], ...(gatewayEnabled ? [['gateway', 8791]] : [])]),
    policy(namespace, consoleName, match(consoleName), 'Ingress', ingressSelector ? [{ from: [ingressSelector],
      ports: [tcp(8787), ...(gatewayEnabled ? [tcp(8791)] : [])] }] : []),
    policy(namespace, consoleName, match(consoleName), 'Egress', [
      { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
        podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }], ports: [tcp(53), { protocol: 'UDP', port: 53 }] },
      { to: [peers(databaseSelector)], ports: [tcp(databasePort)] },
      { to: [peers(producerSelector)], ports: [tcp(producerPort)] },
      ...(oidcEgress ? [oidcEgress] : []),
      ...(gatewayEnabled ? [{ to: [peers(match(workerName))], ports: [tcp(8792)] }] : []),
    ]),
  ]
  if (!gatewayEnabled) return consoleResources
  return [...consoleResources,
    service(namespace, workerName, [['worker', 8792]]),
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { namespace, name: workerName },
      spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: match(workerName) },
        template: { metadata: { labels: match(workerName) }, spec: { automountServiceAccountToken: false,
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } },
          containers: [{ name: 'worker', image, args: ['access-gateway/kubernetesWorker.mjs'], ports: [{ containerPort: 8792 }],
            securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
            env: envList({ OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE: root + '/profile/profile.json',
              OK_GATEWAY_WORKER_TLS_CERT_FILE: root + '/tls/tls.crt', OK_GATEWAY_WORKER_TLS_KEY_FILE: root + '/tls/tls.key',
              OK_GATEWAY_WORKER_CLIENT_CA_FILE: root + '/tls/ca.crt', OK_GATEWAY_WORKER_CLIENT_SHA256: consoleClientPin }),
            volumeMounts: [mount('profile', root + '/profile'), mount('target', root + '/target'), mount('tls', root + '/tls')] }],
          volumes: [volume('profile', 'ok258-access-profile'), volume('target', 'ok258-target-credential'), volume('tls', 'ok258-worker-server')],
        } } } },
    policy(namespace, workerName, match(workerName), 'Ingress', [{ from: [peers(match(consoleName))], ports: [tcp(8792)] }]),
    policy(namespace, workerName, match(workerName), 'Egress', [{ to: [{ ipBlock: { cidr: targetCidr } }], ports: [tcp(targetPort)] }]),
  ]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , baseline, settings] = process.argv
  const objects = renderDevCandidate(JSON.parse(await readFile(baseline, 'utf8')), JSON.parse(await readFile(settings, 'utf8')))
  process.stdout.write(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }, null, 2) + '\n')
}
