// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

afterEach(() => setImmediate())

const root = fileURLToPath(new URL('../../', import.meta.url))
const vite = join(dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin', 'vite.js')
const excluded = /askokai|ask[- ]okai|okaihub|okai-hub|ok ai hub|#\/ok-ai|fixture investigations?|mock.provider|okai-direct-mock-dev|okai-local-llama-qualification|okai-functional-local-development|ollama-chat|investigation-result\/v1alpha[234567]|recorded-pod-evidence\/v2|recorded-synthetic-pod|okai-synthetic-pod-collector|\/api\/console\/v0\/investigations|okai-static-fixture-v1|\/okai-mock\/v1\/chat\/completions|okai-qwen2\.5-1\.5b-q4-k-m|local model-assisted|demo-sitzung|58474/i

async function scanBuild(mode: string, data: string, auth: string, publicDemo = false) {
  const output = await mkdtemp(join(tmpdir(), 'okai-build-'))
  try {
    execFileSync(process.execPath, [vite, 'build', '--mode', mode, '--manifest', '--outDir', output], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'production', VITE_CONSOLE_DATA_MODE: data, VITE_CONSOLE_AUTH_MODE: auth,
        VITE_CONSOLE_PUBLIC_DEMO: publicDemo ? 'true' : 'false' },
      timeout: 25_000,
    })
    const manifest = JSON.parse(await readFile(join(output, '.vite', 'manifest.json'), 'utf8'))
    expect(manifest['index.html']?.file).toMatch(/\.js$/)
    const files = await readdir(output, { recursive: true, encoding: 'utf8' })
    const textAssets = await Promise.all(files.filter((file) => /\.(?:js|css|html|json|svg|txt|map)$/i.test(file))
      .map(async (file) => [file, await readFile(join(output, file), 'utf8')] as const))
    return { files, textAssets }
  } finally {
    await rm(output, { recursive: true, force: true })
  }
}

it.each([
  ['bff', 'prototype', false], ['fixture', 'prototype', true],
] as const)('excludes all OKAI code and markers from standard %s/%s (public demo %s)', async (data, auth, publicDemo) => {
  const { files, textAssets } = await scanBuild('production', data, auth, publicDemo)
  for (const file of files) expect(file).not.toMatch(excluded)
  for (const [file, contents] of textAssets) expect(contents.match(excluded)?.[0], file).toBeUndefined()
}, 30_000)

it.each(['local', 'oidc', 'local-oidc', 'runtime'])('ships governed Ask for regular %s without fixture or pilot code', async auth => {
  const { textAssets } = await scanBuild('production', 'bff', auth)
  const js = textAssets.filter(([file]) => file.endsWith('.js')).map(([, contents]) => contents).join('\n')
  expect(js).toContain('Ask OKAI')
  expect(js).toContain('OK AI Hub')
  expect(js).not.toMatch(/\/__wp15|wp14-history|Recorded · 23 Dec 2026|okai-fixture-issuer/)
  expect(js).toContain('/api/console/v0/investigations')
  expect(js).not.toMatch(/okai-synthetic-pod-collector|okai-local-llama-qualification|okai-direct-mock-dev|recorded-synthetic-pod|investigation-result\/v1alpha[234567]|58474|wp15-local|HolmesGPT · Claude/)
}, 30_000)

it('ships the Dev breakglass pilot UI and its backend policy and scenario gates', async () => {
  const { textAssets } = await scanBuild('production', 'bff', 'breakglass')
  const chunks = textAssets.filter(([file]) => file.endsWith('.js')).map(([, contents]) => contents).join('\n')
  expect(chunks).toContain('Ask OKAI')
  expect(chunks).toContain('OK AI Hub')
  expect(chunks).toContain('liveWorkloadPilot')
  expect(chunks).toContain('/investigations/scenarios')
  expect(chunks).not.toContain('HolmesGPT · Claude Sonnet 5.5')
}, 30_000)

it('checks the scanner against an isolated build and excludes real release configuration even there', async () => {
  const { textAssets } = await scanBuild('okai-fixture', 'bff', 'oidc')
  const js = textAssets.filter(([file]) => file.endsWith('.js')).map(([, contents]) => contents).join('\n')
  expect(js).toContain('Ask OKAI')
  expect(js).toContain('OK AI Hub')
  expect(js).toContain('investigation-result/v1alpha5')
  expect(js).toContain('investigation-result/v1alpha7')
  expect(js).toContain('okai-synthetic-pod-collector')
  expect(js).toContain('recorded-pod-evidence/v2')
  expect(js).not.toContain('okai-qwen2.5-1.5b-q4-k-m')
  expect(js).not.toContain('58474')
}, 30_000)

it('excludes the local provider release and operator scripts from both standard image contexts', async () => {
  const ignore = await readFile(join(root, '.dockerignore'), 'utf8')
  expect(ignore.split(/\r?\n/)).toContain('.okai-dev')
  for (const recipe of ['Dockerfile', 'Dockerfile.preview']) {
    const instructions = await readFile(join(root, recipe), 'utf8')
    expect(instructions).not.toMatch(/^COPY\s+(?:--\S+\s+)*(?:scripts(?:\/okai-local)?\/?|\.\s+\.)\s*$/im)
    expect(instructions).not.toContain('okai-local')
    expect(instructions).not.toMatch(/^ENV .*OKAI_/im)
  }
})
