// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { findRejectedImage } from './recovery-image.mjs'

const deploy = fileURLToPath(new URL('../', import.meta.url))
const live = 'kubernetes/overlays/ok-shared-live/kustomization.yaml'

function deployFiles() {
  // Includes tracked files and local changes, and works on a source export.
  return readdirSync(deploy, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => relative(deploy, join(entry.parentPath, entry.name)))
}

it('keeps rejected image digests and tags out of deploy files', () => {
  const paths = deployFiles()
  expect(paths).toContain('kubernetes/recovery-image.mjs')
  expect(paths).toContain(live)
  const violations = paths.flatMap((path) => {
    const hit = findRejectedImage(readFileSync(join(deploy, path), 'utf8'))
    return hit ? [`${path}: ${hit}`] : []
  })
  expect(violations).toEqual([])
})

it('keeps rejected image digests and tags out of every rendered kustomization', () => {
  const paths = deployFiles().filter((path) => path.split('/').at(-1) === 'kustomization.yaml')
  expect(paths).toContain(live)
  expect(paths).toContain('kubernetes/base/kustomization.yaml')
  for (const path of paths) {
    const rendered = execFileSync('kubectl', ['kustomize', join(deploy, dirname(path))], { encoding: 'utf8' })
    expect(findRejectedImage(rendered), path).toBeUndefined()
  }
})
