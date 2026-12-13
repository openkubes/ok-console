// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('renders the local Kind lab separately with restricted workloads and pinned registry images', () => {
  const overlay = fileURLToPath(new URL('./labs/okai-kind/', import.meta.url))
  const yaml = execFileSync('kubectl', ['kustomize', overlay], { encoding: 'utf8' })
  expect(yaml).toContain('OK_CONSOLE_DEPLOYMENT_POLICY: observed-read-only')
  expect(yaml).toContain('pod-security.kubernetes.io/enforce: restricted')
  expect(yaml).toContain('OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: /run/lab/client.crt')
  expect(yaml).not.toContain('kind: Secret')
  const images = [...yaml.matchAll(/^\s*image:\s+(\S+)$/gm)].map((match) => match[1])
  expect(images).toHaveLength(5)
  expect(images.filter((image) => !/@sha256:[a-f0-9]{64}$/.test(image))).toEqual(['okai-kind-observer:local'])
  expect(yaml.match(/imagePullPolicy: Never/g)).toHaveLength(2)
})
