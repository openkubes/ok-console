// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { findRejectedImage } from './recovery-image.mjs'

const deploy = fileURLToPath(new URL('../', import.meta.url))
const live = 'kubernetes/overlays/ok-shared-live/kustomization.yaml'
const kustomizationNames = new Set(['kustomization.yaml', 'kustomization.yml', 'Kustomization'])
const rejectedTag = 'dev-breakglass-v0.1.0-rc.' + '30'

function deployFiles(root: string, directory = ''): string[] {
  // Includes tracked files and local changes, and works on a source export.
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return deployFiles(root, path)
    if (entry.isFile()) return [path]
    if (entry.isSymbolicLink()) {
      const target = statSync(join(root, path))
      if (target.isDirectory()) throw new Error(`Symlink to a directory under deploy/: ${path}`)
      if (target.isFile()) return [path]
    }
    return []
  })
}

function rejectedInFiles(root: string, paths: string[]) {
  return paths.flatMap((path) => {
    const hit = findRejectedImage(readFileSync(join(root, path), 'utf8'))
    return hit ? [`${path}: ${hit}`] : []
  })
}

function rejectedInRenders(root: string, paths: string[]) {
  const dirs = new Set(paths.filter((path) => kustomizationNames.has(basename(path))).map(dirname))
  return [...dirs].flatMap((dir) => {
    const rendered = execFileSync('kubectl', ['kustomize', join(root, dir)], { encoding: 'utf8' })
    const hit = findRejectedImage(rendered)
    return hit ? [`${dir}: ${hit}`] : []
  })
}

it.each([
  rejectedTag,
  'dev-breakglass-v0.1.0-' + 'rc.31',
  'dev-breakglass-v0.1.0-' + 'rc.33',
  'sha-6b61b72ea686e4d7168e' + 'd190059f5ec18c144214',
  'dev-v0.1.0-' + 'rc.20',
  'console-observer-dev-v0.1.0-' + 'rc.21',
])('matches %s as an entire tag', (tag) => {
  expect(findRejectedImage(`image: "registry/repo:${tag}"`)).toBe(tag)
  expect(findRejectedImage(`Rejected ${tag}.`)).toBe(tag)
  expect(findRejectedImage(`Rejected ${tag}. Next sentence.`)).toBe(tag)
  for (const suffix of [...'0123456789', '.1', '-extra', '_extra']) {
    expect(findRejectedImage(`image: registry/repo:${tag}${suffix}`)).toBeUndefined()
  }
})

it.each([
  '13ce8b6413f633196e085d6d96e6c' + '822d8c474e52a10d15961d1c83f2562f327',
  '9049ce6a2a620471d2ac' + 'dd2b7ddf7d6a599891cd1ec701ffd8d76d0b104f1e54',
  '3700f53fa39f826d4294' + '8ed7a7420b5a7b9249676c11d2578fb3d1fced9785cf',
  '2390f2b9c0d1d61caa8d' + 'cafce74caa4ac0e6aadbb2286ce510cd7944d2dd2012',
  '7fc4c605450a7841e52e' + 'a2ffbb1aebf4dd6473740af64aa0d864abda9cf96a2a',
  'e462147fb0d476b451bf' + '21bcfa87ef8dc4d476600cea869f03cd75f06130674e',
  '8ec367fb6f51cf100864' + 'ce4da850499f5fade09535bd353b8f84547bdabd97d4',
  'dev-breakglass-v0.1.' + '0-rc.31',
  'dev-v0.1.0-r' + 'c.20',
  'sha-4dd41e7d2c8ab844' + '655e63a748f7f2290c4355b9',
])('blocks rejected release identifier %s', (identifier) => {
  expect(findRejectedImage(`image: ghcr.io/openkubes/ok-console:${identifier}`)).toBe(identifier)
})

it.each([
  'f9d1dbe6ccfe6d882ab0059cd6bf5ee6' + '66cbd9fcdf11a1a531fc0ca4e5a6dc8e',
  'dfcaf7b8e5c5d13a3e8de37fd25ce9a9' + 'dfa39146a461529a3f531617108007d5',
  'efa769763dd2ed63e452d05a5007e63a' + '010cfeadf651d44b257f78b706b18a52',
])('blocks rejected digest sha256:%s', (digest) => {
  expect(findRejectedImage(`image: ghcr.io/openkubes/ok-console@sha256:${digest}`)).toBe(digest)
})

it('keeps rejected image digests and tags out of deploy files', () => {
  const paths = deployFiles(deploy)
  expect(paths).toContain('kubernetes/recovery-image.mjs')
  expect(paths).toContain(live)
  expect(rejectedInFiles(deploy, paths)).toEqual([])
})

it('keeps rejected image digests and tags out of every rendered kustomization', () => {
  const paths = deployFiles(deploy)
  expect(paths).toContain(live)
  expect(paths).toContain('kubernetes/base/kustomization.yaml')
  expect(rejectedInRenders(deploy, paths)).toEqual([])
})

it.each(['kustomization.yaml', 'kustomization.yml', 'Kustomization'])('detects a rejected image via %s outside the deploy file scan', (name) => {
  const root = mkdtempSync(join(tmpdir(), 'ok170-rejected-render-'))
  try {
    const external = join(root, 'external')
    const scratch = join(root, 'deploy')
    const overlay = join(scratch, 'overlay')
    mkdirSync(external)
    mkdirSync(overlay, { recursive: true })
    const resources = 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n'
    writeFileSync(join(external, 'kustomization.yaml'), `${resources}- pod.yaml\n`)
    writeFileSync(join(external, 'pod.yaml'), [
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: fixture',
      'spec:', '  containers:', '  - name: console', `    image: ghcr.io/openkubes/ok-console:${rejectedTag}`, '',
    ].join('\n'))
    writeFileSync(join(overlay, name), `${resources}- ../../external\n`)
    const paths = deployFiles(scratch)
    expect(rejectedInFiles(scratch, paths)).toEqual([])
    expect(rejectedInRenders(scratch, paths)).toEqual([`overlay: ${rejectedTag}`])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('scans symlinked files and rejects a symlink to a directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok170-rejected-links-'))
  try {
    const scratch = join(root, 'deploy')
    mkdirSync(scratch)
    writeFileSync(join(root, 'external.txt'), `image: repository:${rejectedTag}\n`)
    symlinkSync(join(root, 'external.txt'), join(scratch, 'file'), 'file')
    expect(rejectedInFiles(scratch, deployFiles(scratch))).toEqual([`file: ${rejectedTag}`])
    symlinkSync(root, join(scratch, 'directory'), 'dir')
    expect(() => deployFiles(scratch)).toThrow('Symlink to a directory under deploy/: directory')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('rejects a symlinked overlay that renders a rejected image outside deploy', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok170-rejected-overlay-link-'))
  try {
    const scratch = join(root, 'deploy')
    const overlays = join(scratch, 'kubernetes', 'overlays')
    const external = join(root, 'hack', 'evil')
    const overlay = join('kubernetes', 'overlays', 'evil')
    mkdirSync(overlays, { recursive: true })
    mkdirSync(external, { recursive: true })
    writeFileSync(join(external, 'kustomization.yaml'), [
      'apiVersion: kustomize.config.k8s.io/v1beta1', 'kind: Kustomization', 'resources:', '- pod.yaml', '',
    ].join('\n'))
    writeFileSync(join(external, 'pod.yaml'), [
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: fixture',
      'spec:', '  containers:', '  - name: console', `    image: ok-console:${rejectedTag}`, '',
    ].join('\n'))
    symlinkSync('../../../hack/evil', join(overlays, 'evil'), 'dir')

    expect(rejectedInRenders(scratch, [join(overlay, 'kustomization.yaml')])).toEqual([`${overlay}: ${rejectedTag}`])
    expect(() => deployFiles(scratch)).toThrow(`Symlink to a directory under deploy/: ${overlay}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
