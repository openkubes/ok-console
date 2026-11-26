// @vitest-environment node

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { findRejectedImage } from './recovery-image.mjs'

const deploy = fileURLToPath(new URL('../', import.meta.url))
const overlays = join(deploy, 'kubernetes/overlays')

it('keeps rejected image digests and tags out of deploy files', () => {
  // The checkout scan includes tracked files and local changes. It also works on a source export.
  const violations = readdirSync(deploy, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .flatMap((entry) => {
      const path = join(entry.parentPath, entry.name)
      const hit = findRejectedImage(readFileSync(path, 'utf8'))
      return hit ? [`${path}: ${hit}`] : []
    })
  expect(violations).toEqual([])
})

it('keeps rejected image digests and tags out of every rendered overlay', () => {
  const dirs = readdirSync(overlays, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  expect(dirs).toContain('ok-shared-live')
  for (const dir of dirs) {
    const rendered = execFileSync('kubectl', ['kustomize', join(overlays, dir)], { encoding: 'utf8' })
    expect(findRejectedImage(rendered), dir).toBeUndefined()
  }
})
