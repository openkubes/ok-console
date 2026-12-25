import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { join } from 'node:path'

export async function run({ page, scope, session, runtime }) {
  const button = name => page.getByRole('button', { name, exact:true })
  const field = page.getByRole('textbox')
  const questions = JSON.parse(await readFile(process.env.CASE_FILE))
  const shot = name => page.screenshot({path:join(process.env.WP15_EVIDENCE,name+'.png'),fullPage:true})
  const observed = []
  page.on('response',async r => {
    if (!r.url().endsWith('/__wp15') || r.status()!==200) return
    const action = r.request().headers()['x-wp15-action']
    const data = await r.json().catch(()=>({}))
    if(data.state==='observed') observed.push(data)
    if(action!=='check') console.log(JSON.stringify({action,...data,nonce:undefined}))
  })
  await expect(field).toHaveValue('')
  await expect(button('Ask OK AI')).toBeDisabled()
  await shot('compose')
  for (const [i,q] of questions.entries()) {
    await field.fill(q)
    await field.press('Enter')
    if (!i) {
      await expect(button('Approve one read')).toBeVisible({timeout:83000})
      await expect(page.locator('.wp15-answer')).toHaveCount(0)
      await shot('approval')
      if (process.env.WP15_FOUNDER === '1') {
        await expect(page.locator('.wp15-time')).toContainText('19 follow-ups')
        if (process.env.DELAY_APPROVAL) await page.waitForTimeout(32000)
      }
      await button('Approve one read').click({timeout:4000})
    }
    await expect(page.locator('.wp15-answer')).toHaveCount(i+1,{timeout:27000})
    await expect(page.locator('.wp15-question').nth(i)).toContainText(q)
  }
  expect(observed.length).toBe(3)
  expect(observed.map(item=>item.focus)).toEqual(JSON.parse(process.env.EXPECT_FOCUS))
  expect(new Set(observed.map(x=>x.invocation)).size).toBe(1)
  expect(observed.every(x=>x.reads===1 && x.collections===1 && x.tools===0 && x.hosted===0)).toBe(true)
  expect(observed.map(x=>x.context)).toEqual([false,true,true])
  expect(new Set(observed.map(item=>item.expires)).size).toBe(1)
  if (process.env.WP15_FOUNDER === '1') {
    expect(observed[0].expires-Date.now()).toBeGreaterThan(120000)
    expect(observed[0].expires-Date.now()).toBeLessThan(300000)
    await field.fill('Can you give me a live status update?')
    await field.press('Enter')
    await expect(page.locator('.wp15-answer').last()).toContainText('Abstained.')
    await expect(page.locator('.wp15-answer')).toHaveCount(4)
  }
  await button('wp14-history-recovery').click()
  await expect(page.getByText('recorded-recovery-state')).toBeVisible()
  await shot('conversation')
  scope.allowed=false
  await expect(page.getByText(/Investigation unavailable/)).toBeVisible({timeout:8000})
  await expect(page.locator('.wp15-exchange')).toHaveCount(0)
  await expect(button('wp14-history-recovery')).toHaveCount(0)
  scope.allowed=true
  await expect(field).toHaveValue('')
  await field.fill('Can you give me a live status update?')
  await field.press('Enter')
  await expect(page.getByText(/Abstained\. The verified/)).toBeVisible()
  expect(await runtime.sessionRuntime.sessionStore.revoke(session.cookie)).toBe(true)
  await field.fill(questions[0])
  const refusal=page.waitForResponse(r=>r.url().endsWith('/__wp15') && r.request().headers()['x-wp15-action']==='ask')
  await field.press('Enter')
  expect((await refusal).status()).toBe(403)
  console.log('PASS browser input, context, single projection, citation, withdrawal, history purge, abstention and session revocation')
}
