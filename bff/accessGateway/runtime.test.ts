import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTargetWorker } from '../../access-gateway/worker.mjs'
import { createLocalGatewayRuntime } from './runtime.mjs'

vi.mock('node:https', async importOriginal => ({
  ...await importOriginal<typeof import('node:https')>(),
  createServer: vi.fn(() => ({
    listening: false,
    once: vi.fn(),
    on: vi.fn(),
    listen(_port: number, _host: string, ready: () => void) { this.listening = true; ready() },
    close() { this.listening = false },
    closeAllConnections: vi.fn(),
  })),
}))
vi.mock('../../access-gateway/worker.mjs', () => ({ startTargetWorker: vi.fn() }))

const setup = (caFile: string) => {
  const browserHandler = vi.fn(async (_input: { generation: string }) => {})
  const gateway = {
    browserHandler, profile: { revision: 'fixture' }, file: '/fixture/profile',
    ready: vi.fn(async () => true), audit: vi.fn(),
  }
  const load = vi.fn(async () => gateway)
  const runtime = createLocalGatewayRuntime({ load, tls: {}, host: '127.0.0.1', port: 8443, outboundPort: 8444,
    expectedOrigin: 'https://console.example', env: {
      OK_CONSOLE_LOCAL_GATEWAY_PORT: '8445', OK_CONSOLE_LOCAL_GATEWAY_CA_FILE: caFile,
    } })
  const end = vi.fn()
  const response = { writeHead: vi.fn(() => ({ end })) }
  return { runtime, load, browserHandler, response, end }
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
beforeEach(async () => {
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
    const { runtime, response, end, load } = setup(caFile)
    await runtime.browser({}, response)
    expect(response.writeHead).toHaveBeenCalledExactlyOnceWith(503, { 'Cache-Control': 'no-store' })
    expect(end).toHaveBeenCalledExactlyOnceWith()
    expect(load).not.toHaveBeenCalled()
  })

  it('returns 503 when the active target is no longer alive', async () => {
    const activated = observeActivations()()
    const alive = vi.fn(() => true)
    vi.mocked(startTargetWorker).mockResolvedValue({ alive, probe: async () => ({ status: 200 }), close: async () => {} })
    const { runtime, response, end, browserHandler } = setup(caFile)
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

  it('gives a new activation a different generation after the worker exits', async () => {
    vi.useFakeTimers()
    const nextActivation = observeActivations()
    const exits: Array<() => void> = []
    vi.mocked(startTargetWorker).mockImplementation(async (_file, _revision, onExit) => {
      exits.push(onExit)
      return { alive: () => true, probe: async () => ({ status: 200 }), close: async () => {} }
    })
    const { runtime, response, browserHandler } = setup(caFile)
    try {
      const activated = nextActivation()
      runtime.start()
      await expect(activated).resolves.toBe('Local access gateway available')
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledOnce()
      const first = browserHandler.mock.calls[0][0].generation

      const reactivated = nextActivation()
      exits[0]()
      await vi.advanceTimersByTimeAsync(2000)
      await expect(reactivated).resolves.toBe('Local access gateway available')
      await runtime.browser({}, response)
      expect(browserHandler).toHaveBeenCalledTimes(2)
      const second = browserHandler.mock.calls[1][0].generation
      expect(first).toMatch(/^[a-f0-9-]{36}$/)
      expect(second).toMatch(/^[a-f0-9-]{36}$/)
      expect(second).not.toBe(first)
    } finally { await runtime.close() }
  })
})
