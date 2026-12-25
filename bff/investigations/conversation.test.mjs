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
// Exact GPT-OSS outputs from the handback receipts (model-repeat.log index 2 and 10, model-final.log index 12).
const plan = (focus, text) => JSON.stringify({ focus, text, refs: ['replicas'] })
it('withholds prose that inverts the server comparison, on both paths', () => {
  const inverted = 'A rolling update can cause a pod to be ready but not yet available if the update process has just started and the pod has not stayed ready for the controller’s minReadySeconds; the update may also temporarily reduce the available count while new replicas are brought up. This explains why ready is above desired but available is below, even though updated matches desired.'
  expect(parsePlan(plan('rollout', inverted), sampleCounts)).toBeNull()
  expect(parsePlan(plan('comparison', 'There are more ready pods than desired.'), sampleCounts)).toBeNull()
  expect(parsePlan(plan('comparison', 'Desired is below ready.'), sampleCounts)).toBeNull()
  expect(parsePlan(plan('comparison', 'Ready is below desired while updated matches desired, so some Pods are not yet Ready.'), sampleCounts))
    .toEqual({ focus: 'comparison', text: 'Ready is below desired while updated matches desired, so some Pods are not yet Ready.' })
  const local = { desired: 2, ready: 3, available: 3, updated: 2, observedAt: 't' }
  expect(parsePlan(plan('comparison', 'Ready is above desired.'), local)).toEqual({ focus: 'comparison', text: 'Ready is above desired.' })
  expect(parsePlan(plan('comparison', 'Fewer ready pods than desired.'), local)).toBeNull()
})
it('withholds prose that presents the comparisons as proof of a rollout, but keeps a rollout hypothesis', () => {
  const overclaim = 'If a rollout is happening, the updated count will match desired while ready and available lag behind; you can verify this by inspecting the Deployment’s rollout status, checking the revision history, and looking for a pending or progressing condition. Comparing the ready and available counts to the desired will confirm whether the rollout is still in progress or has stalled.'
  expect(parsePlan(plan('rollout', overclaim), sampleCounts)).toBeNull()
  const hypothesis = 'A rollout is one possible explanation. Review the Deployment rollout status and revision history to confirm or rule it out.'
  expect(parsePlan(plan('rollout', hypothesis), sampleCounts)).toEqual({ focus: 'rollout', text: hypothesis })
})
it('keeps rejecting commands and placeholders in model prose', () => {
  const command = 'Check the Deployment’s revision history with `kubectl rollout history deployment/<name>` to see if a new ReplicaSet was created.'
  expect(parsePlan(plan('rollout', command), sampleCounts)).toBeNull()
})

it('rejects ambiguous repeated keys and claims without data',()=>{
  expect(parsePlan('{"focus":"ready","focus":"time","text":"at the snapshot","refs":["replicas"]}',facts)).toBeNull()
  expect(parsePlan(JSON.stringify(answer),{...facts, ready:null})).toBeNull()
})

function scenario(idle = 55000) {
  let wall = Date.now(), tick = 0, authorized = true
  const context = { deploymentEpoch:'e', subject:{ method:'OIDC',providerId:'test' },
    session:{ absoluteExpiresAt:new Date(wall+1200000).toISOString(),idleExpiresAt:new Date(wall+idle).toISOString() } }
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

const guidance = {focus:'guidance',text:'A rollout could explain a temporary difference. Check Pod conditions to test that hypothesis.',refs:[]}
const generalStart = s => s.run({}, {scenarioId:'provider-sample-guidance'})

it.each(models)('explains the founder questions without releasing raw conversation to %s',async(provider,endpoint)=>{
  const bodies=[]
  const connect=async()=>async(_path,_signal,body)=>{
    bodies.push(body)
    const content=['```json',JSON.stringify(guidance),'```'].join('\n')
    return provider==='anthropic' ? {role:'assistant',content:[{type:'text',text:content}],stop_reason:'end_turn'}
      : {choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}
  }
  const adapter=await connectProvider({provider,endpoint,model:'test'},'example-key',connect)
  const messages=[]
  for(const question of ['Why would a pod be ready but not available?', 'Could a rolling update explain this?',
    'How would you distinguish between those possibilities?', 'What would you check first and why?',
    'Explain that to a junior Kubernetes administrator.', 'What about readiness at PRIVATE-FOUNDER?']) {
    const plan=await adapter.converse({question,messages,facts},{signal})
    expect(plan).toEqual({focus:'guidance',text:guidance.text})
    messages.push({question,text:'previous-private-text'})
  }
  const wire=bodies.map(body=>JSON.parse(body.messages.at(-1).content))
  expect(wire[0].question.task).toContain('readiness can precede availability')
  expect(wire[1].question.task).toContain('hypothesis')
  expect(wire[1].history).toEqual([wire[0].question])
  expect(wire[2].question.task).toContain('contrast possible explanations')
  expect(wire[3].question.task).toBe('suggest read-only checks')
  expect(wire[4].question.style).toBe('beginner')
  expect(wire[5].history).toHaveLength(4)
  for(const marker of ['PRIVATE-FOUNDER','previous-private-text','private-time','731',...messages.map(m=>m.question)])
    expect(JSON.stringify(bodies)).not.toContain(marker)
})

it('rejects invented sources, mixed prose and snapshot claims in a general discussion',()=>{
  const parse=value=>parsePlan(JSON.stringify(value),undefined,true)
  expect(parse(guidance)).toEqual({focus:'guidance',text:guidance.text})
  expect(parse({...guidance,refs:['replicas']})).toBeNull()
  expect(parse({...guidance,text:'3 replicas are ready.'})).toBeNull()
  expect(parse({...guidance,tool_calls:[]})).toBeNull()
  expect(parse(answer)).toBeNull()
  expect(parsePlan('extra '+JSON.stringify(guidance),facts)).toBeNull()
  expect(parse({focus:'abstain',refs:[],text:''})).toEqual({focus:'abstain'})
})

it('distinguishes scope, model abstention and rejected output without promoting any to evidence',async()=>{
  const s=scenario()
  const {id,decision}=await s.start()
  const broad=await s.run({id,turn:true},{decision,question:'ask about all deployments',consent:true})
  expect(broad.messages[0]).toMatchObject({kind:'scope',text:expect.stringContaining('one Deployment')})
  expect(s.converse).not.toHaveBeenCalled()
  for (const [plan,kind] of [[null,'scope'],[{focus:'abstain'},'abstention'],[{focus:'invalid'},'invalid'],[guidance,'guidance']]) {
    s.converse.mockResolvedValueOnce(plan)
    const reply=await s.ask({id})
    expect(reply.messages.at(-1).kind).toBe(kind)
    expect(reply.messages.at(-1).citations).toBeUndefined()
    expect(reply.observation).toBeUndefined()
    await expect(s.run({id,evidence:'replicas'})).rejects.toMatchObject({status:404})
  }
})

it('uses an empty context after expiry and never revives or transfers evidence',async()=>{
  const s=scenario(900000)
  const old=await s.start()
  await s.ask(old)
  s.setTime(60_000,60_000)
  await expect(s.run({id:old.id})).rejects.toMatchObject({status:404})
  await expect(s.run({id:old.id,evidence:'replicas'})).rejects.toMatchObject({status:404})
  const proposal=await generalStart(s)
  const {id,decision}=proposal
  expect(id).not.toBe(old.id)
  expect(proposal.target).toBeUndefined()
  expect(proposal.expires-old.expires).toBe(600000)
  await expect(s.run({id,turn:true},{decision,question:'Why?'})).rejects.toMatchObject({status:403})
  await expect(s.ask({id,decision:old.decision})).rejects.toMatchObject({status:403})
  s.converse.mockImplementation(async ({general,messages,facts})=>{
    expect(general).toBe(true)
    expect(facts).toBeUndefined()
    expect(messages.every(m=>m.kind==='guidance')).toBe(true)
    return guidance
  })
  const first=await s.ask(proposal)
  expect(first.messages).toHaveLength(1)
  expect(first.target).toBeUndefined()
  expect(first.observation).toBeUndefined()
  await expect(s.ask(proposal)).rejects.toMatchObject({status:403})
  await expect(s.run({id,evidence:'replicas'})).rejects.toMatchObject({status:404})
  await expect(s.run({id},null,{...s.actor,owner:'foreign'})).rejects.toMatchObject({status:404})
  s.setTime(180000,240000)
  const next=await s.ask({id})
  expect(next.expires).toBe(first.expires)
  expect(next.messages).toHaveLength(2)
  s.setTime(420000,660000)
  await expect(s.run({id})).rejects.toMatchObject({status:404})
  s.setTime(-500000,160000)
  await expect(s.ask({id})).rejects.toMatchObject({status:404})
})

it.each([false,true])('drops answers at the session deadline and on withdrawal (general=%s)',async general=>{
  for (const withdrawn of [false,true]) {
    const s=scenario()
    const first=general ? await generalStart(s) : await s.start()
    s.converse.mockImplementationOnce(async()=>{
      if(withdrawn) s.withdraw()
      else s.setTime(55000,55000)
      return guidance
    })
    await expect(s.ask(first)).rejects.toMatchObject({status:403})
    await expect(s.run({id:first.id})).rejects.toMatchObject({status:404})
  }
})

it.each(models)('omits all observation fields and private turns from hosted general discussion on %s',async(provider,endpoint)=>{
  const calls=[]
  let output=JSON.stringify(guidance)
  const connect=async()=>async(_path,_signal,body)=>{
    calls.push(body)
    return provider==='anthropic' ? {role:'assistant',content:[{type:'text',text:output}],stop_reason:'end_turn'}
      : {choices:[{message:{role:'assistant',content:output},finish_reason:'stop'}]}
  }
  const adapter=await connectProvider({provider,endpoint,model:'test'},'example-key',connect)
  const input={general:true,question:'Could this affect service availability in private-name?',facts,
    messages:[{question:'What is a readiness probe in private-name?',text:'private-response'}]}
  expect((await adapter.converse(input,{signal})).focus).toBe('guidance')
  const payload=JSON.parse(calls[0].messages.at(-1).content)
  expect(Object.keys(payload).sort()).toEqual(['general','history','question','synthetic'])
  expect(payload.general).toBe(true)
  expect(payload.synthetic).toBe(true)
  expect(payload.history[0].topics).toContain('readiness probes')
  expect(JSON.stringify(calls)).not.toMatch(/private-name|private-response|private-time|readyVsDesired|731|401/)
  output=JSON.stringify(answer)
  expect((await adapter.converse(input,{signal})).focus).toBe('invalid')
  output=JSON.stringify({...guidance,refs:['replicas']})
  expect((await adapter.converse(input,{signal})).focus).toBe('invalid')
  output=JSON.stringify({focus:'abstain',text:'',refs:[]})
  expect((await adapter.converse(input,{signal})).focus).toBe('abstain')
  output='unparseable private-marker'
  expect(await adapter.converse(input,{signal})).toEqual({focus:'invalid'})
})
