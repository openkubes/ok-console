// @vitest-environment node
// Console v1.2.7 visibility.all (A11): the permission, the gate input and the recorded issuer stay inside their
// allowlisted files, and the OIDC protocol dependencies stay pinned to the versions the issuer binding was verified on.

import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const sources = async (directory: string): Promise<string[]> => (await Promise.all((await readdir(join(root, directory), { withFileTypes: true }))
  .map(async entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'test-fixtures' ? [] : sources(path)
    return /\.(mjs|ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name) ? [path] : []
  }))).flat()
const usingPattern = async (pattern: RegExp) => {
  const files = [...await sources('bff'), ...await sources('src')]
  const matches = await Promise.all(files.map(async file => pattern.test(await readFile(join(root, file), 'utf8')) ? relative('.', file) : null))
  return matches.filter(Boolean).sort()
}

describe('visibility.all dependency pins', () => {
  it('names the permission literal in one module and uses it only in the runtime gate', async () => {
    expect(await usingPattern(/['"`]visibility\.all['"`]/)).toEqual(['bff/clusterVisibility.mjs'])
    expect(await usingPattern(/VISIBILITY_PERMISSION/)).toEqual(['bff/clusterVisibility.mjs', 'bff/security/runtime.mjs'])
  })

  it('reads the recorded issuer only in the OIDC callback, the session store and the gate', async () => {
    expect(await usingPattern(/authenticatedIssuer/)).toEqual(['bff/security/oidc.mjs', 'bff/security/postgresSessionStore.mjs', 'bff/security/runtime.mjs'])
  })

  it('derives display rows in one module, called only by the BFF handler', async () => {
    expect(await usingPattern(/visibilityBlock/)).toEqual(['bff/app.mjs', 'bff/clusterVisibility.mjs'])
    expect(await usingPattern(/activatedClusterIds/)).toEqual(['bff/clusterVisibility.mjs', 'bff/enrollment/project.mjs'])
  })

  it('keeps the protocol client on the verified versions', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    expect(manifest.dependencies['openid-client']).toBe('6.8.7')
    const lock = await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')
    expect(lock).toMatch(/\n {2}openid-client@6\.8\.7:/)
    expect([...lock.matchAll(/\n {2}oauth4webapi@([^:]+):/g)].map(match => match[1])).toEqual(['3.8.7', '3.8.7'])
  })
})
