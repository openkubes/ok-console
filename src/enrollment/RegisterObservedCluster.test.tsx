import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RegisterObservedCluster } from './RegisterObservedCluster'
import source from './RegisterObservedCluster.tsx?raw'

vi.mock('../auth/authClient', () => ({ csrfToken: () => 'c'.repeat(43) }))

type State = 'Current' | 'Stale' | 'Expired' | 'WaitingForObservation' | 'WaitingForInstallation'
const outbound = (state?: State) => ({ environmentId: 'lab', receiverUrl: 'https://receiver.example.test/api/cluster-connection/v0alpha1/observations',
  namespace: 'openkubes-observer', producer: { version: '0.5.0', image: `registry.example.test/observer@sha256:${'b'.repeat(64)}` },
  connections: state ? [{ clusterName: 'edge-1', expiresAt: new Date(Date.now() + 600_000).toISOString(), state }] : [] })

let state: State | undefined
const enrollment = { intent: '11111111-2222-4333-8444-555555555555', expiresAt: new Date(Date.now() + 600_000).toISOString(), installerSha256: 'c'.repeat(64) }
beforeEach(() => {
  state = undefined
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST'
    ? new Response(JSON.stringify(enrollment), { status: 200 })
    : new Response(JSON.stringify({ routes: [], outbound: outbound(state) }), { status: 200 })))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

async function connect() {
  const open = vi.fn(async () => {})
  render(<RegisterObservedCluster openRegisteredCluster={open}/>)
  fireEvent.change(await screen.findByLabelText(/^Cluster name/), { target: { value: 'edge-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Get install command' }))
  await screen.findByLabelText('Install command')
  return open
}

describe('Register Existing Cluster onboarding', () => {
  it('F04: always shows Private mTLS pull, disabled with setup guidance when no authorized route is configured', async () => {
    render(<RegisterObservedCluster openRegisteredCluster={vi.fn()}/>)
    const pull = await screen.findByRole('radio', { name: /Private mTLS pull/ })
    expect(pull).toBeDisabled()
    expect(pull).not.toBeChecked()
    expect(screen.getByRole('radio', { name: /Outbound connector/ })).toBeChecked()
    expect(pull).toHaveAccessibleName(/Not available: no authorized private route is configured/)
    const guidance = document.getElementById(pull.getAttribute('aria-describedby') ?? '')
    expect(guidance).toHaveTextContent('registration.pull.routes')
    expect(guidance).toHaveTextContent('Register Existing Cluster and native access')
    fireEvent.click(pull)
    expect(screen.getByLabelText(/^Cluster name/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Private cluster route')).toBeNull()
  })

  it('F04: offers Private mTLS pull with its authorized routes and no setup guidance once a route is configured', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ routes: [{ id: 'edge', clusterName: 'edge' }], outbound: outbound() }), { status: 200 })))
    render(<RegisterObservedCluster openRegisteredCluster={vi.fn()}/>)
    const pull = await screen.findByRole('radio', { name: /Private mTLS pull/ })
    expect(pull).toBeEnabled()
    expect(pull).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByRole('note')).toBeNull()
    fireEvent.click(pull)
    expect(pull).toBeChecked()
    expect(screen.getByLabelText('Private cluster route')).toHaveValue('edge')
  })

  it('F04: with neither method configured, nothing can be submitted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ routes: [] }), { status: 200 })))
    render(<RegisterObservedCluster openRegisteredCluster={vi.fn()}/>)
    expect(await screen.findByText('No authorized connection method is available.')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Private mTLS pull/ })).toBeDisabled()
    expect(screen.queryByRole('radio', { name: /Outbound connector/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Get install command' })).toBeDisabled()
  })

  it('starts at Connect with distribution-independent prerequisites and no lifecycle prototype', async () => {
    render(<RegisterObservedCluster openRegisteredCluster={vi.fn()}/>)
    await screen.findByLabelText(/^Cluster name/)
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(expect.arrayContaining(['1Connect', '2Install', '3Verify']))
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Connect')
    expect(screen.getByText(/any distribution or provider, including externally managed clusters/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Lifecycle registration/ })).toBeNull()
    expect(source).not.toMatch(/NVKE|NVIDIA|register-lifecycle|simulat/i)
  })

  it('shows the receiver URL, namespace, Producer version and a verified install command', async () => {
    await connect()
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Install')
    const facts = screen.getByLabelText('Installation details')
    expect(facts).toHaveTextContent('https://receiver.example.test/api/cluster-connection/v0alpha1/observations')
    expect(facts).toHaveTextContent('openkubes-observer')
    expect(facts).toHaveTextContent('Version 0.5.0')
    const command = (screen.getByLabelText('Install command') as HTMLTextAreaElement).value
    expect(command).toContain(`'${'c'.repeat(64)}'`)
    expect(command).toContain('shasum -a 256 -c -')
    expect(command).toContain(`--intent '${enrollment.intent}'`)
    expect(screen.getByLabelText('Connection status')).toHaveTextContent('Waiting for the installer to connect.')
  })

  it('moves to Verify with an actionable check, then offers the registered cluster', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const open = await connect()
    state = 'WaitingForObservation'
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100) })
    await waitFor(() => expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Verify'))
    expect(screen.getByLabelText('Connection status')).toHaveTextContent('kubectl get pods --namespace openkubes-observer')
    state = 'Current'
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100) })
    fireEvent.click(await screen.findByRole('button', { name: 'Open edge-1' }))
    expect(open).toHaveBeenCalledWith('edge-1')
    expect(screen.getByLabelText('Connection status')).toHaveTextContent('first current observation were verified')
  })

  it('fails closed when the session cannot register', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })))
    render(<RegisterObservedCluster openRegisteredCluster={vi.fn()}/>)
    expect(await screen.findByText('This session cannot register a cluster.')).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Cluster name/)).toBeNull()
  })
})
