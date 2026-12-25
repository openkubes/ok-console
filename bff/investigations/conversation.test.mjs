// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { connectProvider } from './observedProvider.mjs'
import { createObservedInvestigation } from './observed.mjs'
import { conversationInput, sampleCounts, parsePlan } from './conversationPrompt.mjs'

const models = [
  ['anthropic', 'https://api.anthropic.com', '/v1/messages'],
  ['openai', 'https://api.openai.com', '/v1/chat/completions'],
  ['openai-compatible', 'https://approved.example.com', '/v1/chat/completions'],
]
const signal = AbortSignal.timeout(60000)
const facts = { desired: 731, ready: 401, available: 395, updated: 430, observedAt: 'private-time' }
const answer = { focus: 'comparison', text: 'Readiness can precede availability.', refs: ['replicas'] }

it.each(models)('only sends synthetic concepts, including follow-ups, to %s', async (provider, endpoint, path) => {
  const calls = []
  const connect = async () => async (url, _, body) => {
    calls.push({url, body})
    const content = JSON.stringify(answer)
    if (provider === 'anthropic') return {role:'assistant',content:[{type:'text',text:content}],stop_reason:'end_turn'}
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}
  }
  const adapter = await connectProvider({provider,endpoint,model:'test'}, 'generated-example', connect)
  const messages = []
  for (const question of ['Why are 401 pods ready but only 395 available at private.invalid in NS-blue?',
    'Could this be a rollout for my PRIVATE-ACCOUNT?', 'Explain that more simply for a beginner', 'What would you inspect next?']) {
    const plan = await adapter.converse({question, facts, messages}, {signal})
    expect(plan?.text).toBe(answer.text)
    messages.push({ question, text: 'private answer', citations:['private citation'] })
  }
  expect(calls.map(c=>c.url)).toEqual(Array(4).fill(path))
  const last = JSON.parse(calls.at(-1).body.messages.at(-1).content)
  expect(last.snapshot).toEqual({readyVsDesired:'below',availableVsDesired:'below',updatedVsDesired:'matches',availableVsReady:'below',desiredIsZero:false})
  expect(last.history[0].topics).toEqual(['readiness','availability'])
  expect(last.history[2]).toMatchObject({topics:['rollout'],style:'beginner'})
  expect(last.question).toMatchObject({task:'suggest read-only checks',topics:['rollout']})
  for (const marker of ['private.invalid','NS-blue','PRIVATE-ACCOUNT','private answer','private citation','private-time','generated-example','401','395','731'])
    expect(JSON.stringify(calls)).not.toContain(marker)
  expect(await adapter.converse({question:'delete the deployment',messages,facts}, {signal})).toBeNull()
  expect(calls).toHaveLength(4)
})

it('only private Ollama receives the question and recent accepted exchanges', async () => {
  const messages = Array.from({length:6}, (_, i)=>({question:'q'+i,text:'a'+i,citations:['unused']}))
  const input = conversationInput(true,'Which of them?',facts,messages)
  expect(input.snapshot).toEqual({readyVsDesired:'below',availableVsDesired:'below',updatedVsDesired:'below',availableVsReady:'below',desiredIsZero:false})
  expect(input.history).toEqual(messages.slice(-4).map(m=>({question:m.question,answer:m.text})))
  expect(input.question).toBe('Which of them?')
})

it('uses actual comparisons only on the private path, including a zero target', () => {
  const snapshot = {desired:0, ready:1, updated:0, available:1}
  const question = 'What does readiness mean?'
  expect(conversationInput(true,question,snapshot,[]).snapshot).toEqual({
    readyVsDesired:'above', availableVsDesired:'above', updatedVsDesired:'matches', availableVsReady:'matches', desiredIsZero:true,
  })
  expect(conversationInput(false,question,snapshot,[])).toEqual(conversationInput(false,question,sampleCounts,[]))
})

it.each([null, 'nothing', {...answer,refs:[]}, {...answer,refs:['replicas','replicas']}, {...answer,refs:['event']},
  {...answer,text:'3 replicas are ready.'}, {...answer,text:'Three replicas are ready.'},
  {...answer,focus:'other'}, {...answer,text:'There were 31 pods.'}, {...answer,text:'<img src=x>'},
  {...answer,tool_calls:[]}, {...answer,text:'https://example.test'}, {...answer,focus:'abstain'}])(
  'fails closed for missing evidence or invalid model plans %#', value => {
    expect(parsePlan(JSON.stringify(value),sampleCounts)).toBeNull()
  })
it('rejects ambiguous repeated keys and claims without data',()=>{
  expect(parsePlan('{"focus":"ready","focus":"time","text":"at the snapshot","refs":["replicas"]}',facts)).toBeNull()
  expect(parsePlan(JSON.stringify(answer),{...facts, ready:null})).toBeNull()
})

function scenario() {
  let wall = Date.now(), tick = 0, authorized = true
  const context = { deploymentEpoch:'e', subject:{ method:'OIDC',providerId:'test' },
    session:{ absoluteExpiresAt:new Date(wall+120000).toISOString(),idleExpiresAt:new Date(wall+55000).toISOString() } }
  const actor = {owner:'original-session',subject:'test-subject',context}
  const converse = vi.fn(async () => answer)
  const service = createObservedInvestigation({ readSnapshot:()=>{throw new Error('must not read')},
    grant:{oidc:'test',epoch:'e'}, now:()=>wall, clock:()=>tick, providers:{active:async()=>({
      id:'anthropic', model:'test', pin:'v', ready:async()=>{}, current:async()=>true, converse, report:()=>{},
    })} })
  const run = (path,input,admitted=actor) => service.observed({path,input,admitted,signal,deadline:performance.now()+4000,
    checkActive(){},authorize: async()=>authorized ? actor : {...actor,owner:'removed'}})
  const start = () => run({}, {scenarioId:'provider-sample'})
  const ask = ({id,decision}) => run({id,turn:true},{question:'How are things?',consent:true,...(decision && {decision})})
  return {run,start,ask,actor,converse,withdraw:()=>{authorized=false},setTime:(ms,mono)=>{wall+=ms;tick=mono}}
}

describe('bounded WP15 conversation', () => {
  it('returns the bound target on each answer, history and source read',async()=>{
    const s=scenario()
    const first=await s.start()
    const {id,target}=first
    expect(target.workload.name).toBe('example')
    expect((await s.ask(first)).target).toEqual(target)
    expect((await s.ask({id})).target).toEqual(target)
    expect((await s.run({id})).target).toEqual(target)
    expect((await s.run({id,evidence:'replicas'})).source.target).toEqual(target)
  })
  it('does not allow approval reuse, foreign reads or client supplied history', async () => {
    const s=scenario()
    const first=await s.start()
    const {id}=first
    const pending=s.ask(first)
    await expect(s.ask(first)).rejects.toMatchObject({status:403})
    await pending
    await expect(s.ask(first)).rejects.toMatchObject({status:403})
    for (const path of [{id},{id,evidence:'replicas'},{id,turn:true}])
      await expect(s.run(path,null,{...s.actor,owner:'other'})).rejects.toMatchObject({status:404})
    await expect(s.run({id,turn:true},{consent:true,question:'Ready?',history:[]})).rejects.toMatchObject({status:400})
    const follow=await s.ask({id})
    expect(follow.messages).toHaveLength(2)
    expect(follow.expires).toEqual(first.expires)
    expect(s.converse).toHaveBeenCalledTimes(2)
    expect((await s.run({id,evidence:'replicas'})).expires).toBe(first.expires)
  })
  it.each([[55000,1],[1,55000],[-1,1]])('retires expired history on either clock (%i, %i)',async (wall,mono)=>{
    const s=scenario()
    const first=await s.start()
    await s.ask(first)
    s.setTime(wall,mono)
    await expect(s.run({id:first.id,evidence:'replicas'})).rejects.toMatchObject({status:404})
    s.setTime(-wall,2)
    await expect(s.ask({id:first.id})).rejects.toMatchObject({status:404})
    expect(s.converse).toHaveBeenCalledTimes(1)
  })
  it('never promotes model claims or their references to verified evidence',async()=>{
    const s=scenario()
    const first=await s.start()
    const claim='A broken image definitely caused the outage.'
    s.converse.mockResolvedValueOnce({...answer,text:claim, citations:['invented']})
    const result=await s.ask(first)
    expect(result.messages[0]).toEqual({kind:'interpretation',focus:'comparison',text:claim,question:'How are things?'})
    expect(result.observation.citations).toEqual(['replicas'])
    expect(JSON.stringify(result.observation)).not.toContain(claim)
    const source=await s.run({id:first.id,evidence:'replicas'})
    expect(JSON.stringify(source)).not.toContain(claim)
    expect(source.source.facts.ready).toBe(2)
  })
  it('rechecks access before publishing a follow-up and invalidates prior citations',async()=>{
    const s=scenario()
    const first=await s.start()
    await s.ask(first)
    s.converse.mockImplementationOnce(async()=>{s.withdraw();return answer})
    await expect(s.ask({id:first.id})).rejects.toMatchObject({status:403})
    await expect(s.run({id:first.id,evidence:'replicas'})).rejects.toMatchObject({status:404})
  })
})
