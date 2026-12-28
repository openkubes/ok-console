import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Console v1.2.4 WP03: the release this image was built as. Only the release workflow passes OK_CONSOLE_RELEASE, and
// only then does the Dockerfile write release.json into the image (read-only root filesystem). No environment variable
// is read, so Helm values cannot change the displayed version. Everything else is a development build (null):
// no marker, an unreadable or malformed marker, a prerelease or build suffix, or a version other than package.json's.
export const RELEASE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PLAIN_VERSION = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/

export const releaseFromFiles = (marker, manifest) => {
  try {
    const release = JSON.parse(marker)
    const packageVersion = JSON.parse(manifest)?.version
    const version = release?.version
    return typeof version === 'string' && PLAIN_VERSION.test(version) && version === packageVersion ? version : null
  } catch {
    return null
  }
}

export const readConsoleRelease = async ({ root = RELEASE_ROOT, read = readFile } = {}) => {
  try {
    const [marker, manifest] = await Promise.all([read(join(root, 'release.json'), 'utf8'), read(join(root, 'package.json'), 'utf8')])
    return releaseFromFiles(marker, manifest)
  } catch {
    return null
  }
}
