import { describe, expect, it, vi } from 'vitest'
import { createLocalUsersClient, LocalUsersError } from './localUsersClient'

const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

describe('access assignment client', () => {
  it('posts JSON writes and maps fixed reason codes to clear messages', async () => {
    const fetcher = reply(409, { error: { code: 'FILE_OWNED', message: 'x' } })
    const client = createLocalUsersClient({ fetcher, readCookie: () => 'ok_console_csrf=token-1' })
    const failure = await client.assign({ method: 'Local', identityId: 'id', clusterId: 'cluster-a', namespaces: ['demo'], level: 'Viewer' }).catch(error => error)
    expect(failure).toBeInstanceOf(LocalUsersError)
    expect(failure).toMatchObject({ status: 409, code: 'FILE_OWNED', message: expect.stringContaining('declarative (file/GitOps) mapping') })
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/console/v0/local-identity/assign-access')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
  })

  it('hides the panel on a BFF without direct management and keeps generic messages otherwise', async () => {
    expect(await createLocalUsersClient({ fetcher: reply(404, { error: { code: 'LOCAL_IDENTITY_REJECTED' } }) }).assignments()).toBeUndefined()
    await expect(createLocalUsersClient({ fetcher: reply(403, { error: { code: 'LOCAL_IDENTITY_REJECTED' } }) }).assignments())
      .rejects.toMatchObject({ status: 403, message: 'This action requires the Administrator role.' })
    await expect(createLocalUsersClient({ fetcher: reply(404, { error: { code: 'NOT_FOUND' } }) }).revokeAssignment('a'))
      .rejects.toMatchObject({ status: 404, message: 'That assignment is no longer active.' })
  })
})
