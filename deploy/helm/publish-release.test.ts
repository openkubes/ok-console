// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const workflow = readFileSync(here('../../.github/workflows/publish-release.yaml'), 'utf8')
const chartWorkflow = readFileSync(here('../../.github/workflows/publish-chart.yaml'), 'utf8')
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

  it('scans every platform of the build before anything is public and publishes exactly the scanned bytes (1.4.1)', () => {
    const at = (text: string) => { const index = workflow.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index }
    // The build never pushes: it writes an OCI archive that is verified and scanned on the runner.
    expect(workflow).not.toMatch(/push: true/)
    expect(workflow).toContain('push: false')
    expect(workflow).toContain('outputs: type=oci,dest=${{ runner.temp }}/console-image.tar')
    expect(workflow.match(/severity: CRITICAL,HIGH/g)).toHaveLength(2)
    expect(workflow.match(/ignore-unfixed: true/g)).toHaveLength(2)
    expect(workflow).toContain('input: ${{ runner.temp }}/console-image/amd64')
    expect(workflow).toContain('input: ${{ runner.temp }}/console-image/arm64')
    expect(workflow).toContain("cache: 'false'")
    expect(workflow).toContain('oci-image.sh db-age "${GITHUB_WORKSPACE}/.cache/trivy/db/metadata.json" 24')
    // Order: state, build, layouts, both gates, database age, then the first push; release tags only at the end.
    const order = ['deploy/release/publication-state.sh "${VERSION}" | tee state.txt', 'docker/build-push-action@',
      'oci-image.sh layouts', 'console-image/amd64', 'console-image/arm64', 'oci-image.sh db-age',
      'oci-image.sh push "${RUNNER_TEMP}/console-image" "${IMAGE_NAME}:sha-${GITHUB_SHA}" "${DIGEST}"',
      'anchore/sbom-action@', 'cosign sign --yes "${IMAGE_NAME}@${DIGEST}"', 'deploy/helm/package-release.sh',
      'cosign sign --yes "${CHART_REPOSITORY}', 'oci-image.sh promote "${IMAGE_NAME}" "${DIGEST}" "${VERSION}" "${GITHUB_REF_NAME}"',
      "grep -qx 'state=published' final.txt"]
    for (let i = 1; i < order.length; i += 1) expect(at(order[i]), `${order[i - 1]} before ${order[i]}`).toBeGreaterThan(at(order[i - 1]))
    // Signing, attestation, chart and tags all use the one selected digest: the scanned one, or the one the chart pins.
    expect(workflow).not.toContain('steps.build.outputs.digest')
    expect(workflow.match(/steps\.release\.outputs\.digest/g)!.length).toBeGreaterThanOrEqual(8)
    expect(workflow).toContain('if: failure()')
    // Steps run under bash -eo pipefail, so `script | tee` fails when the script fails (database age, state, layouts).
    expect(workflow).toContain('defaults:\n  run:\n    shell: bash\n')
    expect(workflow.match(/SIGNER_SHA: \$\{\{ github\.sha \}\}/g)).toHaveLength(3)
    const state = readFileSync(here('../release/publication-state.sh'), 'utf8')
    expect(state).toContain('--certificate-github-workflow-sha "$SIGNER_SHA"')
    expect(state).not.toMatch(/cosign verify[^\n]*>\/dev\/null/)
    // Under pipefail a failing state check aborts the step; it must still name the remedy (re-run, never clean up).
    expect(workflow).toContain('| tee state.txt \\\n            || { echo "The publication state of ${GITHUB_REF_NAME} could not be determined (see above): re-run the job." >&2; exit 1; }')
    const script = readFileSync(here('../release/oci-image.sh'), 'utf8')
    expect(script.match(/skopeo copy --all --preserve-digests/g)).toHaveLength(2)
    expect(script).toContain('not the scanned index')
    expect(script).not.toMatch(/docker (build|push)\b|imagetools create/)
  })

  it('qualifies the release pipeline separately, read-only and without publishing', () => {
    const qualify = readFileSync(here('../../.github/workflows/qualify-release-pipeline.yaml'), 'utf8')
    expect(qualify).toContain("branches:\n      - 'qualify/release-pipeline'")
    expect(qualify).toContain('permissions:\n  contents: read\n')
    expect(qualify).not.toMatch(/packages: write|id-token: write|attestations: write|docker\/login-action|cosign sign|push: true|ghcr\.io\/openkubes/)
    expect(qualify).toContain('deploy/release/qualify-publication.sh "${RUNNER_TEMP}/console-image" "${DIGEST}" localhost:5000')
    // The qualification builds and scans exactly as the release does.
    for (const line of ['outputs: type=oci,dest=${{ runner.temp }}/console-image.tar', 'input: ${{ runner.temp }}/console-image/amd64',
      'input: ${{ runner.temp }}/console-image/arm64', 'TRIVY_DB_REPOSITORY: ghcr.io/aquasecurity/trivy-db:2,mirror.gcr.io/aquasec/trivy-db:2',
      'aquasecurity/trivy-action@d2a0b60797ff03db6132bd4e2b293f9b37081297', 'docker/build-push-action@10e90e3645eae34f1e60eeb005ba3a3d33f178e8']) {
      expect(qualify, line).toContain(line)
      expect(workflow, line).toContain(line)
    }
    for (const action of qualify.matchAll(/uses: ([^\s#]+)/g)) expect(action[1]).toMatch(/@[a-f0-9]{40}$/)
    expect(qualify).toMatch(/image: registry:3@sha256:[0-9a-f]{64}/)
    expect(qualify).toContain('defaults:\n  run:\n    shell: bash\n')
    // The workflows run the release scripts directly, so each must be executable as checked out.
    for (const name of ['oci-image.sh', 'publication-state.sh', 'qualify-publication.sh']) {
      expect(statSync(here(`../release/${name}`)).mode & 0o111, `${name} is executable`).toBe(0o111)
    }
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

  it('publishes a chart-only release pinned to the signed image of its appVersion, without rebuilding the image', () => {
    expect(chartWorkflow).toContain("tags:\n      - 'console-chart-v*'")
    // The tag patterns do not overlap: a chart-only tag never starts the image release, and vice versa.
    expect('console-chart-v0.1.2'.startsWith('console-v')).toBe(false)
    expect(chartWorkflow).not.toMatch(/pull_request:|workflow_dispatch:|contents: write|docker\/build-push-action|cosign sign --yes "\$\{IMAGE_NAME\}/)
    for (const permission of ['contents: read', 'packages: write', 'id-token: write', 'attestations: write']) expect(chartWorkflow).toContain(permission)
    expect(chartWorkflow).toContain('git merge-base --is-ancestor "${GITHUB_SHA}" origin/main')
    expect(chartWorkflow).toContain('pnpm exec vitest run deploy/helm')
    expect(chartWorkflow).toContain('"${IMAGE_NAME}:console-v${APP_VERSION}"')
    expect(chartWorkflow).toContain('publish-release.yaml@refs/tags/console-v${APP_VERSION}')
    expect(chartWorkflow).toContain('deploy/helm/package-release.sh "${VERSION}" "${DIGEST}" dist')
    expect(chartWorkflow).toContain('already exists in GHCR')
    expect(chartWorkflow.match(/cosign sign --yes/g)).toHaveLength(1)
    expect(chartWorkflow.match(/cosign verify/g)).toHaveLength(3)
    expect(chartWorkflow).toContain('publish-chart.yaml@${GITHUB_REF}')
    expect(chartWorkflow).not.toMatch(/DOCKER_PASSWORD|REGISTRY_PASSWORD|COSIGN_PRIVATE_KEY/)
    for (const action of chartWorkflow.matchAll(/uses: ([^\s#]+)/g)) expect(action[1]).toMatch(/@[a-f0-9]{40}$/)
  })
})

// Console v1.2.4 WP03 (G4b V6): only a tag that names one release everywhere builds a release image, and only the
// release workflow passes the marker; the Dockerfile refuses a marker that is not package.json's plain version.
describe('Console release version marker (WP03)', () => {
  const check = here('./check-release-version.sh')
  const dockerfile = readFileSync(here('../../Dockerfile'), 'utf8')
  const devWorkflow = readFileSync(here('../../.github/workflows/publish-dev-image.yaml'), 'utf8')
  const verify = (tag: string, chartVersion: string, appVersion: string, packageVersion: string) => {
    const root = mkdtempSync(join(tmpdir(), 'okc-version-'))
    try {
      mkdirSync(join(root, 'deploy/helm/openkubes-console'), { recursive: true })
      writeFileSync(join(root, 'deploy/helm/openkubes-console/Chart.yaml'),
        `apiVersion: v2\nname: openkubes-console\nversion: ${chartVersion}\nappVersion: "${appVersion}"\n`)
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ok-console', version: packageVersion }))
      const result = spawnSync('bash', [check, tag, root], { encoding: 'utf8' })
      return { status: result.status, stderr: result.stderr }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }

  it('V6: refuses a tag, chart version, appVersion or package.json that does not name the same plain release', () => {
    expect(verify('1.2.4', '1.2.4', '1.2.4', '1.2.4')).toEqual({ status: 0, stderr: '' })
    expect(verify('1.2.4', '1.2.3', '1.2.4', '1.2.4').stderr).toMatch(/chart version 1.2.3 does not match release 1.2.4/)
    expect(verify('1.2.4', '1.2.4', '1.2.3', '1.2.4').stderr).toMatch(/chart appVersion 1.2.3 does not match release 1.2.4/)
    expect(verify('1.2.4', '1.2.4', '1.2.4', '1.2.3').stderr).toMatch(/package.json version 1.2.3 does not match release 1.2.4/)
    for (const tag of ['1.2.4-rc.1', '1.2.4+b1', 'v1.2.4', '1.2', '01.2.4']) {
      expect(verify(tag, tag, tag, tag).stderr, tag).toMatch(/must be MAJOR.MINOR.PATCH/)
    }
    // The checked-in release metadata agrees with itself.
    const pkg = JSON.parse(readFileSync(here('../../package.json'), 'utf8')).version
    expect(spawnSync('bash', [check, pkg], { encoding: 'utf8' }).status).toBe(0)
  })

  it('passes the marker only from the release workflow, after the check, and writes it only when set', () => {
    expect(workflow.indexOf('deploy/helm/check-release-version.sh "${VERSION}"')).toBeGreaterThan(workflow.indexOf('actions/setup-node@'))
    expect(workflow.indexOf('deploy/helm/check-release-version.sh "${VERSION}"')).toBeLessThan(workflow.indexOf('docker/build-push-action@'))
    expect(workflow).toContain('OK_CONSOLE_RELEASE=${{ env.VERSION }}')
    // Development images and chart-only releases never carry a marker.
    expect(devWorkflow).not.toContain('OK_CONSOLE_RELEASE')
    expect(chartWorkflow).not.toContain('OK_CONSOLE_RELEASE')
    expect(dockerfile).toContain('AS release-marker')
    expect(dockerfile).toContain('if (!version) process.exit(0)')
    expect(dockerfile).toContain('version !== expected')
    expect(dockerfile).toContain('COPY --chown=1000:1000 --from=release-marker /marker/ ./')
    expect(dockerfile).toContain('org.opencontainers.image.version="${OK_CONSOLE_RELEASE}"')
    // No ENV carries the release into the running Console.
    expect(dockerfile).not.toMatch(/^ENV[^\n]*OK_CONSOLE_RELEASE/m)
  })
})
