import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enrollmentPath, useCanRegister } from './connectionApi'

afterEach(() => vi.unstubAllGlobals())

describe('useCanRegister', () => {
  it('shows register entries only after the server authorizes the enrollment options request', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    const { result } = renderHook(() => useCanRegister(true, 'local:qa-admin'))
    expect(result.current).toBe(false)
    await waitFor(() => expect(result.current).toBe(true))
    expect(fetcher).toHaveBeenCalledWith(enrollmentPath, expect.objectContaining({ credentials: 'same-origin' }))
  })

  it('stays hidden when the server refuses, the request fails or enrollment is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })))
    const refused = renderHook(() => useCanRegister(true, 'local:qa-reader'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(refused.result.current).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const failed = renderHook(() => useCanRegister(true, 'local:qa-reader'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(failed.result.current).toBe(false)
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    expect(renderHook(() => useCanRegister(false, 'local:qa-admin')).result.current).toBe(false)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not carry an earlier session\'s answer over to a new session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    const { result, rerender } = renderHook(({ key }) => useCanRegister(true, key), { initialProps: { key: 'local:qa-admin' } })
    await waitFor(() => expect(result.current).toBe(true))
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    rerender({ key: 'local:qa-reader' })
    expect(result.current).toBe(false)
  })
})
