import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { demoCookies } from '../demo.mjs'

export async function run({ page, scope, session, runtime }) {
  const turn = randomUUID()
  const questions = JSON.parse(await readFile(process.env.CASE_FILE))
  const send = async (action, question, nonce) => {
    const data = await page.evaluate(async opts => {
      const csrf = document.cookie.match(/__Host-ok_console_csrf=([^;]+)/)?.[1]
      const r = await fetch('/__wp15',{method:'POST',headers:{'x-csrf-token':csrf,'x-wp15-turn':opts.turn,
        'x-wp15-action':opts.action,...(opts.question?{'x-wp15-question':opts.question}:{}),
        ...(opts.nonce?{'x-wp15-decision':opts.nonce}:{})}})
      return {...await r.json(), status:r.status}
    },{turn,action,question:question && Buffer.from(question).toString('base64url'),nonce})
    console.log(JSON.stringify({action,...data,nonce:undefined}))
    return data
  }
  expect((await send('follow',questions[1])).status).toBe(403)
  const pending = await send('ask',questions[0])
  expect(pending.state).toBe('pending')
  expect((await send('follow',questions[1])).status).toBe(403)
  expect((await send('approve',null,'foreign')).status).toBe(403)
  const first = await send('approve',null,pending.nonce)
  expect(first.state).toBe('observed')
  expect((await send('approve',null,pending.nonce)).status).toBe(403)
  const extended = process.env.WP15_FOUNDER === '1'
  expect(pending.limit).toBe(extended ? 20 : 3)
  if (extended) expect(first.expires).toBeGreaterThan(pending.expires)
  else expect(first.expires).toBe(pending.expires)
  for (let n = 2; n <= pending.limit; n++) {
    const q=questions[(n-1)%questions.length]
    const answer=await send('follow',q)
    expect(answer.state).toBe('observed')
    expect(answer.index).toBe(n)
    expect(answer.expires).toBe(first.expires)
    expect(answer.invocation).toBe(first.invocation)
    expect(answer.reads).toBe(1)
    expect(answer.collections).toBe(1)
    expect(answer.hosted).toBe(0)
    expect(answer.context).toBe(true)
  }
  expect((await send('follow',questions[1])).status).toBe(403)
  expect((await send(first.counter[0])).state).toBe('citation')
  await page.context().addCookies(demoCookies(await runtime.issueFixtureSession()))
  expect((await send(first.support[0])).status).toBe(403)
  await page.context().addCookies(demoCookies(session))
  expect((await send(first.support[0])).state).toBe('citation')
  scope.allowed = false
  scope.allowed = true
  expect((await send(first.support[0])).status).toBe(403)
  console.log('PASS', pending.limit, 'answers, immutable expiry, next turn denied, no replay, foreign session and withdrawal denied')
}
