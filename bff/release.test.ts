// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { readConsoleRelease, releaseFromFiles } from './release.mjs'
import { injectInstallation, installationDocument } from './installation.mjs'

// Console v1.2.4 WP03 (plan §4, G4b): the release marker is trusted only when it names a plain release equal to the
// image's package.json; anything else is a development build.
const manifest = (version: string) => JSON.stringify({ name: 'ok-console', version })
const marker = (version: unknown) => JSON.stringify({ version, revision: 'a'.repeat(40) })
const dirs: string[] = []
const image = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'okc-release-'))
  dirs.push(root)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
  return root
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('Console release marker (WP03)', () => {
  it('V1: accepts a plain release equal to package.json', async () => {
    expect(releaseFromFiles(marker('1.2.4'), manifest('1.2.4'))).toBe('1.2.4')
    expect(await readConsoleRelease({ root: image({ 'release.json': marker('1.2.4'), 'package.json': manifest('1.2.4') }) })).toBe('1.2.4')
  })

  it('V2/V3: no marker, a mismatch, a prerelease or build suffix, or a malformed file is a development build', async () => {
    expect(await readConsoleRelease({ root: image({ 'package.json': manifest('1.2.4') }) })).toBeNull()
    for (const [file, pkg] of [
      [marker('1.2.3'), manifest('1.2.4')],
      [marker('1.2.4-rc.1'), manifest('1.2.4-rc.1')],
      [marker('1.2.4+build.7'), manifest('1.2.4+build.7')],
      [marker('v1.2.4'), manifest('v1.2.4')],
      [marker('01.2.4'), manifest('01.2.4')],
      [marker(' 1.2.4'), manifest(' 1.2.4')],
      [marker(124), manifest('124')],
      [marker(null), manifest('1.2.4')],
      ['{"version":', manifest('1.2.4')],
      ['', manifest('1.2.4')],
      ['"1.2.4"', manifest('1.2.4')],
      [marker('1.2.4'), '{'],
      [marker('1.2.4'), JSON.stringify({})],
    ]) expect(releaseFromFiles(file, pkg), file).toBeNull()
    expect(await readConsoleRelease({ root: image({ 'release.json': marker('1.2.4') }) })).toBeNull()
  })

  it('V4: reads no environment variable, so a Helm value cannot set the version', async () => {
    const source = readFileSync(new URL('./release.mjs', import.meta.url), 'utf8')
    expect(source).not.toMatch(/process\.env|node:process/)
    const previous = process.env.OK_CONSOLE_RELEASE
    process.env.OK_CONSOLE_RELEASE = '9.9.9'
    try {
      expect(await readConsoleRelease({ root: image({ 'package.json': manifest('9.9.9') }) })).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.OK_CONSOLE_RELEASE
      else process.env.OK_CONSOLE_RELEASE = previous
    }
  })

  it('this source tree carries no marker, so local and CI builds are development builds', async () => {
    expect(await readConsoleRelease()).toBeNull()
  })

  it('V8: travels in the existing installation document, null for a development build', () => {
    expect(installationDocument().release).toBeNull()
    expect(installationDocument({ release: '1.2.4' }).release).toBe('1.2.4')
    const html = injectInstallation('<html><head></head><body></body></html>', installationDocument({ release: '1.2.4' }))
    expect(JSON.parse(/id="ok-console-installation">([^<]*)</.exec(html)![1]).release).toBe('1.2.4')
  })
})

// Console v1.2.4 WP03 (V5): the displayed version comes only from the image's release marker. No frontend source may
// carry the package version, so a rebuilt main can never look like the last release.
const src = fileURLToPath(new URL('../src', import.meta.url))
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name: string) => {
  const path = join(dir, name)
  if (statSync(path).isDirectory()) return sources(path)
  return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : []
})

describe('release version in frontend sources (WP03)', () => {
  it('contains no version literal and no package.json import', () => {
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string
    const files = sources(src)
    expect(files.length).toBeGreaterThan(50)
    // Comments may name a release ("Console v1.2.4 WP02"); code may not.
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    expect(code('a // v9.9.9\nb /* 9.9.9 */ c \'https://x\'')).toBe('a \nb  c \'https://x\'')
    for (const file of files) {
      const text = code(readFileSync(file, 'utf8'))
      for (const literal of [version, '1.2.4']) expect(text.includes(literal) ? `${file}: ${literal}` : '').toBe('')
      expect(/package\.json/.test(text) ? file : '').toBe('')
      expect(/OpenKubes Console v\d/.test(text) ? file : '').toBe('')
    }
  })
})
