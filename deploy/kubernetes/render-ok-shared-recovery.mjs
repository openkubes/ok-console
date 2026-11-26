#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadExpectedDigests } from './recovery-image.mjs'
import { renderRecovery } from './recovery-render.mjs'

async function main() {
  const outputArgument = process.argv[2]
  if (process.argv.length !== 3 || !outputArgument || outputArgument.startsWith('-')) {
    console.error('Usage: node deploy/kubernetes/render-ok-shared-recovery.mjs <new-output-directory>')
    process.exit(2)
  }

  const outputDirectory = resolve(outputArgument)
  const values = {
    bootstrapEpoch: `ok-shared-bootstrap-${randomUUID()}`,
    bootstrapAuthorizationRevision: `ok-shared-bootstrap-auth-${randomUUID()}`,
    postRecoveryEpoch: `ok-shared-post-recovery-${randomUUID()}`,
    postRecoveryAuthorizationRevision: `ok-shared-breakglass-${randomUUID()}`,
  }

  const expectedDigests = await loadExpectedDigests()
  const { bootstrapManifest, postRecoveryManifest, imageDigests } = await renderRecovery(expectedDigests, values)

  await mkdir(outputDirectory, { mode: 0o700 })
  await writeFile(`${outputDirectory}/bootstrap.yaml`, bootstrapManifest, { mode: 0o600 })
  await writeFile(`${outputDirectory}/post-recovery.yaml`, postRecoveryManifest, { mode: 0o600 })
  await writeFile(`${outputDirectory}/recovery-evidence.json`, `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    imageDigests: imageDigests,
    ...values,
    singleUse: true,
  }, null, 2)}\n`, { mode: 0o600 })

  console.log(JSON.stringify({ outputDirectory, ...values, imageDigests: imageDigests, singleUse: true }))
}

await main()
