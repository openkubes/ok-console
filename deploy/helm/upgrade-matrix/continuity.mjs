// Continuity probe for an existing registered cluster across a Console upgrade. Signs in once and keeps that browser
// session through the upgrade; every INTERVAL ms it records the cluster's observation freshness and the session.
// Writes JSON lines to $OUT/probe.jsonl (no secret) until $STOP_FILE exists, then checks a fresh sign-in.
//   BASE=https://localhost:<port> USERNAME=… PASSWORD=… OUT=<dir> CLUSTER_NAME=… STOP_FILE=<path> node continuity.mjs
import { chromium } from '@playwright/test'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { BASE, USERNAME, PASSWORD, OUT, CLUSTER_NAME, STOP_FILE } = process.env
const INTERVAL = Number(process.env.INTERVAL ?? 5000)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const browser = await chromium.launch()

const signIn = async () => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  await page.goto(BASE + '/', { waitUntil: 'load' })
  await page.getByLabel('Username', { exact: true }).fill(USERNAME)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: /Sign out of OpenKubes Console/ }).waitFor({ timeout: 30_000 })
  return page
}
// Same-origin reads with the page's session cookie; a dropped connection (pod restart) is a sample, not an error.
const get = (page, path) => page.evaluate(async (url) => {
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' })
    return { status: response.status, body: await response.json().catch(() => null) }
  } catch (error) {
    return { status: 0, error: String(error).slice(0, 80) }
  }
}, path)
const sessionOf = (body) => body?.data ? { subject: body.data.subject?.id, source: body.data.subject?.identitySource,
  permissions: [...(body.data.permissions ?? [])].sort() } : null

const page = await signIn()
const list = await get(page, '/api/console/v0/clusters')
const cluster = list.body?.data?.items?.find((item) => item.name === CLUSTER_NAME)
if (!cluster) throw new Error(`cluster ${CLUSTER_NAME} not listed (status ${list.status})`)
const initialSession = sessionOf((await get(page, '/api/console/v0/session')).body)
writeFileSync(join(OUT, 'probe-start.json'), JSON.stringify({ cluster: { id: cluster.id, name: cluster.name }, session: initialSession }, null, 1))

while (!existsSync(STOP_FILE)) {
  const started = Date.now()
  const detail = await get(page, `/api/console/v0/clusters/${encodeURIComponent(cluster.id)}`)
  const session = await get(page, '/api/console/v0/session')
  appendFileSync(join(OUT, 'probe.jsonl'), JSON.stringify({
    t: started, status: detail.status, error: detail.error,
    id: detail.body?.data?.id, freshness: detail.body?.meta?.freshness, observedAt: detail.body?.meta?.observedAt,
    readiness: detail.body?.data?.readiness, revision: detail.body?.data?.revision,
    sessionStatus: session.status, sessionSame: session.status === 200
      ? JSON.stringify(sessionOf(session.body)) === JSON.stringify(initialSession) : null,
  }) + '\n')
  await sleep(Math.max(0, INTERVAL - (Date.now() - started)))
}

// After the upgrade: a fresh sign-in sees the same subject and permissions and the same cluster.
const fresh = await signIn()
const after = sessionOf((await get(fresh, '/api/console/v0/session')).body)
const listed = (await get(fresh, '/api/console/v0/clusters')).body?.data?.items?.find((item) => item.name === CLUSTER_NAME)
writeFileSync(join(OUT, 'probe-end.json'), JSON.stringify({ freshSignIn: after, sameAuthorization: JSON.stringify(after) === JSON.stringify(initialSession),
  cluster: listed ? { id: listed.id, name: listed.name } : null, sameCluster: listed?.id === cluster.id }, null, 1))
await browser.close()
