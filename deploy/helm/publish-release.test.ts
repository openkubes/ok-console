// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const workflow = readFileSync(here('../../.github/workflows/publish-release.yaml'), 'utf8')
const script = here('./package-release.sh')
const digest = `sha256:${'c'.repeat(64)}`
// The release version is the chart version.
const version = /^version: (\S+)$/m.exec(readFileSync(here('./openkubes-console/Chart.yaml'), 'utf8'))![1]
const observer = `ghcr.io/openkubes/observed-state-producer@sha256:${'d'.repeat(64)}`
const run = (...args: string[]) => {
  const out = mkdtempSync(join(tmpdir(), 'okc-release-'))
  try {
    const result = spawnSync('bash', [script, ...args.map(arg => arg.replace('OUT', out))], { encoding: 'utf8' })
    const values = result.status === 0
      ? spawnSync('helm', ['show', 'values', result.stdout.trim()], { encoding: 'utf8' }).stdout : ''
    return { status: result.status, stderr: result.stderr, values }
  } finally { rmSync(out, { recursive: true, force: true }) }
}

describe('Console release publication (founder D5)', () => {
  it('publishes only console-v tags from main with the established controls and keyless signatures', () => {
    expect(workflow).toContain("tags:\n      - 'console-v*'")
    expect(workflow).not.toMatch(/pull_request:|workflow_dispatch:|contents: write/)
    for (const permission of ['contents: read', 'packages: write', 'id-token: write', 'attestations: write']) expect(workflow).toContain(permission)
    expect(workflow).toContain('git merge-base --is-ancestor "${GITHUB_SHA}" origin/main')
    expect(workflow).toContain('pnpm test:non-postgres')
    expect(workflow).toContain('OK_CONSOLE_TEST_LOCAL_BROWSER=true pnpm test:postgres')
    expect(workflow).toContain('AUTH_MODE: runtime\n')
    expect(workflow).toContain('VITE_CONSOLE_AUTH_MODE=${{ env.AUTH_MODE }}')
    expect(workflow).toContain('severity: CRITICAL,HIGH')
    expect(workflow).toContain('format: spdx-json')
    expect(workflow.match(/actions\/attest-build-provenance@/g)).toHaveLength(2)
    expect(workflow.match(/cosign sign --yes/g)).toHaveLength(2)
    expect(workflow.match(/cosign verify/g)).toHaveLength(3)
    expect(workflow).toContain('deploy/helm/package-release.sh "${VERSION}" "${DIGEST}" dist')
    expect(workflow).toContain('already exists in GHCR')
    expect(workflow).not.toMatch(/DOCKER_PASSWORD|REGISTRY_PASSWORD|COSIGN_PRIVATE_KEY/)
    for (const action of workflow.matchAll(/uses: ([^\s#]+)/g)) expect(action[1]).toMatch(/@[a-f0-9]{40}$/)
  })

  it('packages the chart with the Console digest and refuses an unpinned observer, a wrong version or a bad digest', () => {
    const ok = run(version, digest, 'OUT', '', observer)
    expect(ok.status, ok.stderr).toBe(0)
    expect(ok.values).toContain(`  digest: "${digest}"`)
    expect(ok.values).toContain(`  image: "${observer}"`)
    // The release commit pins the published Producer in values.yaml: packaging keeps it as is.
    const pinned = run(version, digest, 'OUT')
    expect(pinned.status, pinned.stderr).toBe(0)
    expect(pinned.values).toMatch(/^ {2}image: "ghcr\.io\/openkubes\/observed-state-producer@sha256:[0-9a-f]{64}"/m)
    expect(run(version, digest, 'OUT', '', 'ghcr.io/openkubes/observed-state-producer:latest').stderr).toMatch(/observer.image must be pinned/)
    expect(run('9.9.9', digest, 'OUT', '', observer).stderr).toMatch(/does not match release/)
    expect(run(version, 'sha256:abc', 'OUT', '', observer).stderr).toMatch(/sha256:<64 hex>/)
  })
})
