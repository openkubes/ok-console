import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTargetWorker } from '../../access-gateway/worker.mjs'
import { createLocalGatewayRuntime } from './runtime.mjs'

vi.mock('../../access-gateway/worker.mjs', () => ({ startTargetWorker: vi.fn() }))

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close(error => {
      if (error) reject(error)
      else if (!address || typeof address === 'string' || address.port < 1024) reject(new Error('Expected an unprivileged TCP port'))
      else resolve(address.port)
    })
  })
})

const setup = (caFile: string, gatewayPort: number) => {
  const browserHandler = vi.fn<(input: object) => Promise<void>>(async () => {})
  const revokeHandler = vi.fn<(input: object) => Promise<void>>(async () => {})
  const gateway = {
    browserHandler, revokeHandler, profile: { revision: 'fixture', clusterId: 'cluster-a', namespace: 'demo', username: 'ok-access:dev' }, file: '/fixture/profile',
    ready: vi.fn(async () => true), audit: vi.fn(),
  }
  const load = vi.fn(async () => gateway)
  const runtime = createLocalGatewayRuntime({ load, tls: {}, host: '127.0.0.1', port: 443, outboundPort: 444,
    expectedOrigin: 'https://console.example', env: {
      OK_CONSOLE_LOCAL_GATEWAY_PORT: String(gatewayPort), OK_CONSOLE_LOCAL_GATEWAY_CA_FILE: caFile,
    } })
  const end = vi.fn()
  const response = { writeHead: vi.fn(() => ({ end })) }
  return { runtime, load, browserHandler, revokeHandler, response, end }
}

const observeActivations = () => {
  let report: ((status: string) => void) | undefined
  vi.spyOn(console, 'log').mockImplementation((status: string) => {
    if (status !== 'Local access gateway unavailable') report?.(status)
  })
  return () => new Promise<string>(resolve => { report = resolve })
}

let directory: string | undefined
let caFile: string
let gatewayPort: number
beforeEach(async () => {
  gatewayPort = await freePort()
  directory = await mkdtemp(join(tmpdir(), 'local-gateway-runtime-'))
  caFile = join(directory, 'ca.pem')
  await writeFile(caFile, rootCertificates[0])
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(startTargetWorker).mockReset()
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

describe('Local gateway runtime', () => {
  it('returns 503 without loading a gateway when inactive', async () => {
    const { runtime, response, end, load } = setup(caFile, gatewayPort)
    await runtime.browser({}, response)
    expect(response.writeHead).toHaveBeenCalledExactlyOnceWith(503, { 'Cache-Control': 'no-store' })
    expect(end).toHaveBeenCalledExactlyOnceWith()
    expect(load).not.toHaveBeenCalled()
  })

  it('returns 503 when the active target is no longer alive', async () => {
    const activated = observeActivations()()
    const alive = vi.fn(() => true)
    vi.mocked(startTargetWorker).mockResolvedValue({ alive, probe: async () => ({ status: 200 }), close: async () => {} })
    const { runtime, response, end, browserHandler } = setup(caFile, gatewayPort)
    try {
      runtime.start()
      await expect(activated).resolves.toBe('Local access gateway available')
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledOnce()
      browserHandler.mockClear()
      // The worker is dead, but its exit callback has not yet retired the activation.
      alive.mockReturnValue(false)
      await runtime.browser({}, response)
      expect(response.writeHead).toHaveBeenCalledExactlyOnceWith(503, { 'Cache-Control': 'no-store' })
      expect(end).toHaveBeenCalledExactlyOnceWith()
      expect(browserHandler).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it('serves revocation while the gateway is unavailable and reactivates after the worker exits (OK-261)', async () => {
    vi.useFakeTimers()
    const nextActivation = observeActivations()
    const exits: Array<() => void> = []
    let alive = true
    vi.mocked(startTargetWorker).mockImplementation(async (_file, _revision, onExit) => {
      exits.push(onExit)
      return { alive: () => alive, probe: async () => ({ status: 200 }), close: async () => {} }
    })
    const { runtime, response, browserHandler, revokeHandler } = setup(caFile, gatewayPort)
    const revoke = { url: '/api/console/v0/clusters/fixture/local-kubeconfig-revoke' }
    try {
      // Before the profile is loaded there is nothing to revoke against.
      await runtime.browser(revoke, response)
      expect(response.writeHead).toHaveBeenLastCalledWith(503, expect.anything())
      const activated = nextActivation()
      runtime.start()
      await expect(activated).resolves.toBe('Local access gateway available')
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledOnce()
      expect(browserHandler.mock.calls[0][0]).not.toHaveProperty('generation')

      alive = false
      exits[0]()
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledOnce()
      await runtime.browser(revoke, response)
      expect(revokeHandler).toHaveBeenCalledOnce()

      alive = true
      const reactivated = nextActivation()
      await vi.advanceTimersByTimeAsync(2000)
      await expect(reactivated).resolves.toBe('Local access gateway available')
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledTimes(2)
    } finally { await runtime.close() }
  })

  it('answers R1 reviews only for the active profile and only from a 201 allowed decision', async () => {
    const activated = observeActivations()()
    const read = vi.fn(async (operation: { kind: string, resource: string }) =>
      operation.resource === 'pods' ? { status: 201, allowed: true } : operation.resource === 'events' ? { status: 403, allowed: true } : { status: 201, allowed: false })
    const { runtime } = setup(caFile, gatewayPort)
    const own = { clusterId: 'cluster-a', namespace: 'demo', principal: { kind: 'User', name: 'ok-access:dev' } }
    expect(await runtime.review(own, 'pods')).toBe(false)
    vi.mocked(startTargetWorker).mockResolvedValue({ alive: () => true, probe: async () => ({ status: 200 }), read, close: async () => {} })
    try {
      runtime.start()
      await expect(activated).resolves.toBe('Local access gateway available')
      expect(await runtime.review(own, 'pods')).toBe(true)
      expect(read).toHaveBeenLastCalledWith({ kind: 'review', resource: 'pods' })
      expect(await runtime.review(own, 'events')).toBe(false)
      expect(await runtime.review(own, 'deployments')).toBe(false)
      read.mockClear()
      for (const other of [{ ...own, clusterId: 'cluster-b' }, { ...own, namespace: 'other' }, { ...own, namespace: null },
        { ...own, principal: { kind: 'User', name: 'ok-access:other' } }, { ...own, principal: { kind: 'ServiceAccount', name: 'ok-access:dev' } }]) {
        expect(await runtime.review(other, 'pods')).toBe(false)
      }
      expect(read).not.toHaveBeenCalled()
      read.mockRejectedValueOnce(new Error('worker down'))
      expect(await runtime.review(own, 'pods')).toBe(false)
    } finally { await runtime.close() }
  })
})
