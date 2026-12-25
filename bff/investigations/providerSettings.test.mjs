import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { it, expect, vi } from 'vitest'
import { SessionEnvelopeCodec } from '../security/envelope.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { providerSettings } from './providerSettings.mjs'
import { publicAddress, profile, connectProvider } from './observedProvider.mjs'
import { createObservedInvestigation } from './observed.mjs'

const profiles = [
  { provider: 'ollama', endpoint: 'https://ollama.lab.svc', model: 'gpt-oss:20b', digest: 'a'.repeat(64) },
  { provider: 'openai', endpoint: 'https://api.openai.com', model: 'a' },
  { provider: 'anthropic', endpoint: 'https://api.anthropic.com', model: 'b' },
  { provider: 'openai-compatible', endpoint: 'https://example.test', model: 'c' },
  { provider: 'openai', endpoint: 'https://api.openai.com', model: 'd' },
]
const token = randomBytes(32).toString('base64url')
const secret = randomBytes(32).toString('hex')
const origin = 'https://console.test'
const context = { sessionId: 'sha256:example', subject: { method: 'OIDC', providerId: 'realm', subjectId: 'sub', id: 'alice' },
  csrfDigest: digestSessionValue(token), deploymentEpoch: 'one', session: { idleExpiresAt: '2099-01-01', absoluteExpiresAt: '2099-01-01' } }
function fixture(mode = 'console', catalog = profiles) {
  let row
  const audit = []
  const pool = { connect: async () => ({ release() {}, query: async (sql,args) => {
    if (sql.includes('UPDATE ok_console.okai_provider') && args[4] !== row.revision) return { rowCount: 0 }
    if (sql.includes('INSERT INTO ok_console.okai_provider_audit')) audit.push(args)
    else if (sql.includes('ok_console.okai_provider')) row = { revision: args[1], key_id: args[2], ciphertext: args[3] }
    return { rowCount: 1 }
  } }), query: async () => ({ rows: row ? [row] : [] }) }
  const codec = new SessionEnvelopeCodec({ primaryKeyId: 'test', keys: { test: randomBytes(32) } })
  const authorize = vi.fn(async () => ({ context, decision: { allowed: true } }))
  const calls = []
  const connect = (config,key) => connectProvider(config,key, async () => async (path,_,data) => {
    calls.push({path, data})
    if (path === '/api/tags') return { models: [{ name: config.model, digest: config.digest }] }
    if (config.provider !== 'ollama' && key !== secret) throw new Error('Rejected credential')
    const content = JSON.stringify(data.messages?.[0]?.content?.includes('Ask OKAI') || data.system?.includes('Ask OKAI')
      ? {focus:'ready', text:'Some replicas are still becoming ready.', refs:['replicas']} : { focus: 'ready' })
    const message = { role: 'assistant', content }
    if (path === '/api/chat') return { message, done: true, done_reason: 'stop', model: config.model }
    if (path === '/v1/messages') return { content: [{ type: 'text', text: content }], role: 'assistant', stop_reason: 'end_turn' }
    return { choices: [{ message, finish_reason: 'stop' }] }
  })
  const init = () => providerSettings({ pool, codec, connect, authorize, readKey: async () => secret,
    env: { OK_CONSOLE_OIDC_PROVIDER_ID:'realm', OK_CONSOLE_OIDC_ENABLED:'true', OK_CONSOLE_OKAI_MANAGEMENT:mode,
      OK_CONSOLE_OKAI_PROFILES:JSON.stringify(catalog) } })
  const providers = init()
  const run = (data,csrf = token) => providers.settings({ expectedOrigin: origin, response: new EventEmitter(),
    request:{ method:data ? 'POST' : 'GET', headers:{ 'x-csrf-token':csrf, origin, 'content-type':'application/json' } }, readJson: async () => data })
  return { providers, run, init, audit, authorize, calls, pool, stored: () => JSON.stringify([row,audit]) }
}
it('pins public endpoints, rejects private destinations and URL userinfo', () => {
  for (const host of ['127.0.0.1','169.254.169.254','10.1.1.1','::1','192.168.3.2','100.100.100.200','168.63.129.16']) expect(publicAddress(host)).toBe(false)
  expect(() => profile({ ...profiles[1],allowObserved:true })).toThrow()
  expect(publicAddress('1.1.1.1')).toBe(true)
  for (const endpoint of ['https://x@api.openai.com','http://remote.test','https://service.ns.svc','https://127.0.0.1','https://example.test/path']) {
    expect(() => profile({ ...profiles[3],endpoint })).toThrow()
  }
})
it('verifies all four protocols, switches models, seals keys and disables on removal', async () => {
  const f = fixture()
  let revision = 'empty'
  for (const i of [0,1,4,2,3]) {
    const data = { ...profiles[i], action:'save',revision,...(i && i !== 4 ? {key:secret} : {}) }
    delete data.digest
    const saved = await f.run(data)
    expect(saved.active.model).toBe(profiles[i].model)
    expect(f.calls.at(-1).data.model).toBe(profiles[i].model)
    expect(JSON.stringify(saved)+f.stored()).not.toContain(secret)
    const active = await f.init().active()
    expect(active.id).toBe(profiles[i].provider)
    expect(active.model).toBe(profiles[i].model)
    revision = saved.revision
  }
  expect(f.calls.map(c=>c.path)).toEqual(['/api/tags','/api/chat','/v1/chat/completions','/v1/chat/completions','/v1/messages','/v1/chat/completions'])
  expect((await f.run({action:'remove',revision})).active).toBeNull()
  await expect(f.init().active()).rejects.toMatchObject({status:503})
  expect(f.audit.length).toBe(6)
})
it('contains failures, stale edits, bad keys, unapproved destinations and authorization withdrawal', async () => {
  const f = fixture()
  const save = { ...profiles[1], key:secret, action:'save', revision:'empty' }
  await expect(f.run(save,'wrong')).rejects.toMatchObject({status:403})
  f.authorize.mockResolvedValueOnce({decision:{allowed:false}})
  await expect(f.run(save)).rejects.toMatchObject({status:403})
  await expect(f.run({...save,endpoint:'https://example.test'})).rejects.toMatchObject({status:400})
  expect(f.calls).toHaveLength(0)
  expect((await f.run({...save,action:'test'})).active).toBeNull()
  const saved = await f.run(save)
  await expect(f.run(save)).rejects.toMatchObject({status:409})
  await expect(f.run({...save,revision:saved.revision,key:'invalid'})).rejects.toMatchObject({status:503})
  expect((await f.run()).revision).toBe(saved.revision)
  expect(f.audit).toHaveLength(1)
})
it('keeps deployment Secret authoritative and does not persist it',async () => {
  const f = fixture('deployment',[profiles[2]])
  expect((await f.run({...profiles[2],revision:'deployment',action:'test'})).tested).toBe(true)
  await expect(f.run({action:'remove',revision:'deployment'})).rejects.toMatchObject({status:403})
  expect(f.stored()).not.toContain(secret)
  expect(f.audit).toHaveLength(0)
})
it('discards an old SELECT delivered after the next configuration commit',async () => {
  const f = fixture()
  const {revision} = await f.run({...profiles[1],action:'save',revision:'empty',key:secret})
  const provider = await f.providers.active()
  const before = await f.pool.query()
  let resume
  vi.spyOn(f.pool,'query').mockImplementationOnce(() => new Promise(resolve=>{resume=()=>resolve(before)}))
  const pending = provider.current()
  await f.run({action:'remove',revision})
  resume()
  expect(await pending).toBe(false)
})
it('keeps publication closed until every overlapping commit has acknowledged',async () => {
  const f = fixture()
  const connect = f.pool.connect
  const ack = []
  vi.spyOn(f.pool,'connect').mockImplementation(async () => {
    const db = await connect()
    return { ...db, query: (sql,args) => sql === 'COMMIT'
      ? new Promise(resolve=>ack.push(resolve)) : db.query(sql,args) }
  })
  const save = revision => f.run({...profiles[1],key:secret,action:'save',revision})
  const first = save('empty')
  await vi.waitFor(()=>expect(ack).toHaveLength(1))
  const second = save((await f.run()).revision)
  await vi.waitFor(()=>expect(ack).toHaveLength(2))
  ack[0]()
  await first
  const active = await f.providers.active()
  expect(await active.current()).toBe(false)
  ack[1]()
  await second
  expect(await active.current()).toBe(true)
})
it('uses only synthetic evidence and server-owned topic history with hosted free text',async () => {
  const f = fixture()
  await f.run({...profiles[1],key:secret,revision:'empty',action:'save'})
  const readSnapshot = vi.fn()
  const service = createObservedInvestigation({ readSnapshot, grant:{epoch:'one',oidc:'realm'},providers:f.providers })
  const admitted = { owner:'A',subject:'alice',context }
  const invoke = (path,input) => service.observed({path,input,admitted,authorize: async()=>admitted,
    signal:AbortSignal.timeout(4000),deadline:performance.now()+4000,checkActive(){} })
  const start = () => invoke({}, {scenarioId:'provider-sample'})
  const first = await start()
  const turn = {id:first.id,turn:true}
  expect(first.evidenceMode).toBe('sample')
  expect(first.questions).toBeUndefined()
  const question = 'Why are only 954 replicas ready in private-123?'
  await expect(invoke(turn,{decision:first.decision,question})).rejects.toMatchObject({status:403})
  await expect(invoke(turn,{decision:first.decision,question,consent:true,history:[]})).rejects.toMatchObject({status:400})
  const result = await invoke(turn,{decision:first.decision,question,consent:true})
  expect(result.observation.citations).toEqual(['replicas'])
  expect(result.messages[0].text).toBe('Some replicas are still becoming ready.')
  expect(result.observation.text).toContain('2 ready')
  await expect(invoke(turn,{decision:first.decision,question,consent:true})).rejects.toMatchObject({status:403})
  await expect(invoke(turn,{question:'What next?'})).rejects.toMatchObject({status:403})
  const follow=await invoke(turn,{question:'What would you check next?',consent:true})
  expect(follow.messages.map(m=>m.question)).toEqual([question,'What would you check next?'])
  expect(follow.expires).toBe(first.expires)
  const wire=JSON.stringify(f.calls)
  for(const marker of ['private-123','954 replicas',question,'Some replicas are still','What would you check next?',first.id,first.decision])
    expect(wire).not.toContain(marker)
  expect(JSON.parse(f.calls.at(-1).data.messages.at(-1).content).history[0].topics).toEqual(['readiness'])
  const before = f.calls.length
  const unsupported = await invoke(turn,{question:'private',consent:true})
  expect(unsupported.messages.at(-1).focus).toBe('abstain')
  expect(f.calls).toHaveLength(before)
  expect(readSnapshot).not.toHaveBeenCalled()
  const rev = (await f.run()).revision
  await f.run({...profiles[2],key:secret,revision:rev,action:'save'})
  await expect(invoke({id:first.id,evidence:'replicas'})).rejects.toMatchObject({status:404})
})
it('binds Local TOTP, exact target, session, provider generation and evidence through publication', async () => {
  const grant = { local:true, epoch:'one', tenantId:'t', clusterUid:'cu', namespace:'lab', namespaceUid:'nu', deployment:'sample', deploymentUid:'du' }
  const time = new Date().toISOString()
  const scopeObject = {environmentId:'env',tenantIds:['t']}
  const item = { name:'sample',namespace:'lab',uid:'du' }
  const observed = {status:'observed',clusterId:'one',observedAt:time}
  const deployments = {status:'observed',items:[{...item,replicas:{desired:1,available:0,ready:0,updated:1}}]}
  const snapshot = { observedAt:time,environment:{id:'env'},clusters:[{id:'one',ownership:{tenantId:'t',environmentId:'env'}}],
    evidence:[],placements:[],metrics:[],sourceHealth:{freshness:'Current'},
    workloadInventory:{...observed,deployments:[{...item,resourceVersion:'42',desiredReplicas:1,availableReplicas:0}]},
    resourceInventory:{...observed,kinds:{deployments,namespaces:{status:'observed',items:[{name:'lab',uid:'nu',phase:'Active'}]}}} }
  const admitted = { owner:'one',subject:'user',scopeObject,context:{...context,subject:{method:'Local',providerId:'installation-local',assurance:['Password','TOTP']}} }
  let approved = true
  const reason = vi.fn(async () => ({focus:'ready',text:'No replicas are ready.'}))
  const provider = {id:'ollama',pin:'first',observed:true,ready:async()=>{},current:async()=>approved,converse:reason,report:()=>{}}
  const service = createObservedInvestigation({ readSnapshot:async()=>snapshot,grant,providers:{active:async()=>provider} })
  const run = (path,input,who=admitted) => service.observed({path,input,admitted:who,authorize:async()=>who,
    signal:AbortSignal.timeout(3000),deadline:performance.now()+3000,checkActive(){} })
  const start = () => run({}, {scenarioId:'observed-deployment'})
  expect(service.eligible({...admitted.context,subject:{...admitted.context.subject,assurance:['Password']}})).toBe(false)
  const {id,decision} = await start()
  const ask = () => run({id,turn:true},{question:'Ready?',decision})
  expect((await ask()).observation.text).toContain('0 ready')
  await expect(ask()).rejects.toMatchObject({status:403})
  await expect(run({id},null,{...admitted,owner:'foreign'})).rejects.toMatchObject({status:404})
  expect((await run({id,evidence:'replicas'})).source.target.workload.uid).toBe('du')
  grant.deploymentUid='replaced'
  await expect(run({id,evidence:'replicas'})).rejects.toMatchObject({status:403})
  grant.deploymentUid='du'
  await expect(run({id})).rejects.toMatchObject({status:404})
  for (const phase of ['dispatch','publication']) {
    const proposal = await start()
    let checks = 0
    const calls = reason.mock.calls.length
    const authorize = async () => {
      if (++checks === (phase === 'dispatch' ? 1 : 2)) approved = false
      return admitted
    }
    await expect(service.observed({path:{id:proposal.id,turn:true}, input:{question:'ready?',decision:proposal.decision},
      admitted, authorize, signal:AbortSignal.timeout(3000),deadline:performance.now()+3000,checkActive(){} })).rejects.toMatchObject({status:403})
    expect(reason.mock.calls.length-calls).toBe(phase === 'dispatch' ? 0 : 1)
    approved=true
    await expect(run({id:proposal.id})).rejects.toMatchObject({status:404})
  }
  const next=await start()
  reason.mockImplementationOnce(async()=>{ approved=false; return 'ready' })
  await expect(run({id:next.id,turn:true},{question:'Ready?',decision:next.decision})).rejects.toMatchObject({status:403})
  approved=true
  await expect(run({id:next.id})).rejects.toMatchObject({status:404})
  expect(reason).toHaveBeenCalledTimes(3)

  const chat=await run({}, {scenarioId:'observed-deployment-guidance'})
  let dispatched
  reason.mockImplementationOnce(async (input) => {
    dispatched=structuredClone(input)
    return {focus:'guidance',text:'A readiness probe checks whether a Pod can receive traffic.'}
  })
  const discussion=await run({id:chat.id,turn:true},{decision:chat.decision,question:'What is a readiness probe?'})
  expect(dispatched).toMatchObject({general:true,facts:undefined,messages:[]})
  expect(discussion.observation).toBeUndefined()
  expect(discussion.target).toBeUndefined()
  expect(discussion.messages.at(-1).kind).toBe('guidance')
  grant.deploymentUid='replaced'
  await expect(run({id:chat.id})).rejects.toMatchObject({status:403})
  grant.deploymentUid='du'
  await expect(run({id:chat.id})).rejects.toMatchObject({status:404})
})
