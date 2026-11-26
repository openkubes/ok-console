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
