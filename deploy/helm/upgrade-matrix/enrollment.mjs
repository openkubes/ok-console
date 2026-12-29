// Enrollment regression (R1): Register Existing Cluster → Outbound → the real installer, which downloads the pinned
// Producer chart archive, verifies its SHA-256 and runs Helm on the target cluster → first current observation.
// Adapted from the Console 0.1.1 registration qualification. Prints no secret.
//   BASE=https://localhost:<port> USERNAME=… PASSWORD=… WORK=<0700 dir> OUT=<dir> CA_BUNDLE=<Console ca.crt>
//   TARGET_KUBECONFIG=<target cluster> CLUSTER_NAME=… node deploy/helm/upgrade-matrix/enrollment.mjs
import { chromium } from '@playwright/test'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { BASE, USERNAME, PASSWORD, WORK, OUT, CA_BUNDLE, TARGET_KUBECONFIG, CLUSTER_NAME } = process.env
const results = []
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const browser = await chromium.launch()
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true })
try {
  await page.goto(BASE + '/', { waitUntil: 'load' })
  await page.getByLabel('Username', { exact: true }).fill(USERNAME)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: /Sign out of OpenKubes Console/ }).waitFor({ timeout: 20_000 })
  await page.goto(BASE + '/#/register')
  await page.getByRole('radio', { name: /Outbound connector/ }).waitFor({ timeout: 15_000 })
  await page.getByRole('radio', { name: /Outbound connector/ }).check()
  await page.getByLabel('Cluster name').fill(CLUSTER_NAME)
  await page.getByRole('button', { name: 'Get install command' }).click()
  const box = page.getByRole('textbox', { name: /install command/i })
  await box.waitFor({ timeout: 15_000 })
  const installCommand = await box.inputValue()
  await shot('enroll-01-install-command')
  // The command exactly as shown, from a shell whose kubectl context is the target; the browser bridge is recorded.
  const launcher = join(WORK, 'browser-launcher')
  mkdirSync(launcher, { recursive: true, mode: 0o700 })
  const bridgeFile = join(WORK, 'bridge-url')
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(launcher, name), '#!/bin/sh\numask 077\nprintf "%s" "$1" > "$BRIDGE_FILE"\n')
    chmodSync(join(launcher, name), 0o700)
  }
  const env = { ...process.env, PATH: `${launcher}:${process.env.PATH}`, BRIDGE_FILE: bridgeFile, KUBECONFIG: TARGET_KUBECONFIG,
    NODE_EXTRA_CA_CERTS: CA_BUNDLE, CURL_CA_BUNDLE: CA_BUNDLE }
  delete env.PASSWORD
  const install = spawn('/bin/bash', ['-c', installCommand], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = []
  install.stdout.on('data', (chunk) => lines.push(chunk.toString()))
  install.stderr.on('data', (chunk) => lines.push(chunk.toString()))
  const exited = new Promise((resolve) => install.on('exit', resolve))
  for (let i = 0; i < 150 && !existsSync(bridgeFile); i++) await sleep(200)
  const bridge = existsSync(bridgeFile) ? readFileSync(bridgeFile, 'utf8') : ''
  check('installer opens the signed-in Console for authorization', bridge.startsWith(BASE + '/#/terminal-enrollment?'))
  const approve = await context.newPage()
  await approve.goto(bridge)
  await approve.getByText('Authorization received. Continue in your terminal.').waitFor({ timeout: 20_000 })
  await approve.close()
  const code = await Promise.race([exited, sleep(240_000).then(() => 'timeout')])
  const output = lines.join('')
  writeFileSync(join(OUT, 'installer-output.txt'), output.split(PASSWORD).join('<redacted>'))
  check('installer verified the pinned archive and Helm completed', code === 0 && output.includes('Producer enrolled.'), `exit ${code}`)
  check('installer output holds no secret', !output.includes(PASSWORD) && !/PRIVATE KEY|id_token|access_token/.test(output))
  const verified = page.getByText('Connected. The cluster identity and its first current observation were verified.')
  await verified.waitFor({ timeout: 180_000 })
  check('Verify: cluster identity and first current observation verified', await verified.isVisible())
  check('Verify: the registered cluster can be opened', await page.getByRole('button', { name: `Open ${CLUSTER_NAME}` }).isVisible())
  await shot('enroll-02-verified')
} catch (error) {
  console.log(`ERROR ${error.message.split('\n')[0]}`)
  await shot('enroll-99-error').catch(() => {})
  results.push(false)
}
await browser.close()
console.log(`SUMMARY ${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
