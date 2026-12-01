#!/usr/bin/env bash
# M2/M5 contract: inputs/{pre-h,post-h,post-upgrade,rollback,forward}/ hold builder inputs.
# build-packages accepts an optional fourth inputs-dir argument (default: beside config).
# check-target is a pre-setup check; post-setup callers must supply the run nonce.
set -Eeuo pipefail
if (( BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 4) )); then
  echo 'STOP usage bash >= 4.4 required' >&2
  exit 2
fi
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  check-target) [[ $# == 2 || ( $# == 3 && $3 == --post-setup ) ]] || { echo 'STOP usage check-target <run-config> [--post-setup]' >&2; exit 2; } ;; # guard: cli-arguments
  expectations) [[ $# == 4 ]] || { echo 'STOP usage expectations <run-config> <packages-dir> <new-output-dir>' >&2; exit 2; } ;;
  seed) [[ $# == 3 ]] || { echo 'STOP usage seed <run-config> <new-output-dir>' >&2; exit 2; } ;;
  build-packages) [[ $# == 3 || $# == 4 ]] || { echo 'STOP usage build-packages <run-config> <new-output-dir> [inputs-dir]' >&2; exit 2; } ;;
  run|cleanup) [[ $# == 3 ]] || { echo 'STOP usage run|cleanup <run-config> <output-dir> (run exit 3 means recovery RB incomplete)' >&2; exit 2; } ;;
  *) echo 'STOP usage unknown subcommand' >&2; exit 2 ;;
esac
exec node --input-type=module - "$SCRIPT_DIR" "$@" <<'JS'
import { pathToFileURL } from 'node:url'
import { resolve, dirname } from 'node:path'
const [dir, command, path, output, inputs] = process.argv.slice(2)
try {
  const { loadConfig } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/config.mjs')))
  const config = loadConfig(path)
  if (command === 'check-target') {
    const { checkTarget } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/target.mjs')))
    const postSetup = output === '--post-setup' // guard: cli-post-setup
    const nonce = process.env.OK170_RUN_NONCE
    if (postSetup && (typeof nonce !== 'string' || !nonce.trim())) throw new Error('STOP target marker nonce required (CLI)') // guard: cli-required-nonce
    checkTarget(config, postSetup ? { nonce } : { setup: true })
    console.log('TARGET OK')
  } else if (command === 'expectations') {
    const { serverExpectations } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/expectations-server.mjs')))
    serverExpectations(config, output, inputs)
    console.log('EXPECTATIONS OK')
  } else if (command === 'seed') {
    const { seed } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/seed.mjs')))
    await seed(config, output, { nonce: process.env.OK170_RUN_NONCE })
    console.log('SEED OK')
  } else if (command === 'run' || command === 'cleanup') {
    const { runRehearsal, cleanupRehearsal } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/run.mjs')))
    if (command === 'run') {
      const result = await runRehearsal(config, output)
      console.log(result)
      if (result === 'REHEARSAL INCOMPLETE: RB') process.exitCode = 3 // guard: run-cli-incomplete
    } else { cleanupRehearsal(config, output); console.log('CLEANUP OK') }
  } else {
    const { buildPackages } = await import(pathToFileURL(resolve(dir, 'rehearse-ok170/packages.mjs')))
    buildPackages(config, output, inputs ?? resolve(dirname(path), 'inputs'))
    console.log('PACKAGES OK')
  }
} catch (error) {
  // Child stdout/stderr and supplied values never enter the diagnostic channel.
  console.error(error.message.startsWith('STOP ') ? error.message : 'STOP rehearsal operation failed')
  process.exitCode = error.code === 'OK170_PHASE_STOP' ? 1 : 2 // guard: procedure-cli-stop
}
JS
