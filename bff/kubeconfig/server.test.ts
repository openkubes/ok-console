// @vitest-environment node
import { writeSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { createRuntimeHttpHandler } from '../runtimeHttp.mjs'
import { createConsoleServer } from '../server.mjs'

vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  writeSync: vi.fn(),
}))

const path = '/api/console/v0/clusters/cluster-dev-example/kubeconfig'
const write = vi.mocked(writeSync)
let server: Server | undefined

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server?.close(() => resolve()))
  }
  server = undefined
  write.mockReset()
})

const start = async (enabled = true, decision: Record<string, unknown> = { allowed: true }) => {
  const kubeconfig = enabled ? {
    prepare: vi.fn(async () => ({ filename: 'dev-example.kubeconfig', body: 'kind: Config' })),
    audit: vi.fn(({ outcome, reason, operation }) => ({ event: 'kubeconfig_access', outcome, reason, operation })),
  } : null
  const runtimeHttpFactory = vi.fn(createRuntimeHttpHandler)
  const runtime = await createConsoleServer({
    env: {},
    sourceFactory: () => ({}),
    sessionRuntimeFactory: async () => ({ authorizer: async () => decision, kubeconfig }),
    runtimeHttpFactory,
  })
  server = runtime.server
  await new Promise<void>(resolve => runtime.server.listen(0, '127.0.0.1', resolve))
  const address = runtime.server.address() as AddressInfo
  return { url: `http://127.0.0.1:${address.port}${path}`, runtimeHttpFactory, kubeconfig }
}

it('wires the enabled kubeconfig service and writes its audit record to stdout', async () => {
  write.mockImplementation((_fd, line) => Buffer.byteLength(line))
  const { url, runtimeHttpFactory, kubeconfig } = await start()
  const response = await fetch(url)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('kind: Config')
  expect(runtimeHttpFactory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kubeconfigEnabled: true }))
  expect(kubeconfig?.prepare).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledExactlyOnceWith(process.stdout.fd, Buffer.from(
    '{"event":"kubeconfig_access","outcome":"allow","reason":"AUTHORIZED","operation":"kubeconfig"}\n',
  ))
})

it('wires kubeconfig as disabled when the session runtime has no service', async () => {
  const { url, runtimeHttpFactory } = await start(false)
  const response = await fetch(url)
  expect(response.status).toBe(404)
  await response.text()
  expect(runtimeHttpFactory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kubeconfigEnabled: false }))
  expect(write).not.toHaveBeenCalled()
})

it.each(['a short write', 'a write error'])('denies the attachment on %s from the stdout audit sink', async failure => {
  if (failure === 'a short write') write.mockReturnValueOnce(0)
  else write.mockImplementationOnce(() => { throw new Error('private-stdout-error') })
  write.mockImplementation((_fd, line) => Buffer.byteLength(line))
  const { url } = await start()
  const response = await fetch(url)
  expect(response.status).toBe(404)
  expect(response.headers.get('content-disposition')).toBeNull()
  expect(await response.text()).not.toMatch(/kind: Config|private-stdout-error/)
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(process.stdout.fd, Buffer.from(
    '{"event":"kubeconfig_access","outcome":"deny","reason":"AUDIT_UNAVAILABLE","operation":"kubeconfig"}\n',
  ))
})

// UAM-1 (ADR-Platform-052): Console access never issues a kubeconfig, even where an OIDC kubeconfig profile exists.
const grant = [{ clusterId: 'cluster-dev-example', namespaceScope: 'All', namespaces: [], level: 'Viewer' }]
it.each(['kubeconfig', 'kubeconfig-availability'])('denies %s when the cluster permission comes only from Console access', async operation => {
  write.mockImplementation((_fd, line) => Buffer.byteLength(line))
  const { url, kubeconfig } = await start(true, { allowed: true, consoleAccess: grant, consoleAccessOnly: ['platform.read', 'clusters.read', 'evidence.read'] })
  const response = await fetch(url.replace(/kubeconfig$/, operation))
  expect(response.status).toBe(404)
  expect(response.headers.get('content-disposition')).toBeNull()
  expect(await response.text()).not.toMatch(/kind: Config/)
  expect(kubeconfig?.prepare).not.toHaveBeenCalled()
  expect(write).toHaveBeenCalledExactlyOnceWith(process.stdout.fd, Buffer.from(
    `{"event":"kubeconfig_access","outcome":"deny","reason":"CONSOLE_ACCESS_ONLY","operation":"${operation}"}\n`,
  ))
})

it('keeps the kubeconfig of a session whose own mapping grants the cluster permission, Console access aside', async () => {
  write.mockImplementation((_fd, line) => Buffer.byteLength(line))
  const { url, kubeconfig } = await start(true, { allowed: true, consoleAccess: grant, consoleAccessOnly: [] })
  const response = await fetch(url)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('kind: Config')
  expect(kubeconfig?.prepare).toHaveBeenCalledTimes(1)
})
