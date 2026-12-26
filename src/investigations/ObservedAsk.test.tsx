import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PRESENTATION_CONTRACT_VERSION } from '../domain/presentationContract'
import ObservedAsk from './ObservedAsk'
import ProductHub from './aiHub/Hub'
import { clearInvestigationHistory } from './aiHub/history'

const owner = 'a'.repeat(48)
let cookie = owner
const target = { cluster: 'synthetic', namespace: 'sample', workload: {name: 'example'} }
function setup() {
  const events = new EventTarget()
  vi.stubGlobal('cookieStore', events)
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => '__Host-ok_console_csrf=' + cookie)
  const expires = Date.now()+59000
  const scenarios = {provider: 'anthropic', model: 'test-model', scenarios:[{id:'provider-sample', evidenceMode:'sample',target}]}
  const proposal = {id:'inv-test',decision:'first-only',expires,target,provider:'anthropic',model:'test-model',
    evidenceMode:'sample',endpoint:'https://api.anthropic.com'}
  const messages: object[] = []
  const reply = (data: object, kind = 'InvestigationResult') => Response.json({data, kind, apiVersion:PRESENTATION_CONTRACT_VERSION})
  const fetcher = vi.fn(async (path: string, init?:RequestInit) => {
    if (path.endsWith('/scenarios')) return reply(scenarios,'InvestigationScenarioList')
    if (path.endsWith('/investigations')) return reply(proposal)
    if (path.endsWith('/turn')) {
      const {question} = JSON.parse(String(init?.body))
      messages.push({question,kind:'interpretation',text:'A readiness probe could explain the delay.'})
      return reply({id:proposal.id,expires,messages,observation:{text:'2 ready',qualification:'One snapshot',citations:['replicas']}})
    }
    if (path.endsWith('/evidence/replicas')) return reply({expires,source:'approved source'})
    return reply({expires})
  })
  vi.stubGlobal('fetch',fetcher)
  const end = vi.fn()
  return {fetcher,events,end,proposal,reply}
}

afterEach(() => {
  cleanup()
  clearInvestigationHistory()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  cookie = owner
})

it('restores Hub navigation with the active profile and no fixture or pilot labels',async()=>{
  const {end,fetcher}=setup()
  render(<ProductHub endSession={end}/>)
  expect(await screen.findByText('anthropic · test-model')).toBeVisible()
  expect(screen.getByRole('link',{name:'Open Ask OKAI'})).toHaveAttribute('href','#/ask-okai')
  expect(screen.getByRole('link',{name:'View history'})).toHaveAttribute('href','#/ok-ai/history')
  expect(screen.queryByText(/live synthetic|provider qualification|mock provider/i)).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('uses free text on every hosted turn, keeps references off model prose and fetches the source on demand',async()=>{
  const {end,fetcher}=setup()
  render(<ObservedAsk endSession={end}/>)
  const input=await screen.findByRole('textbox',{name:'Your question'})
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(2)
  fireEvent.change(input,{target:{value:'Why the discrepancy?'}})
  fireEvent.click(screen.getByRole('button',{name:'Approve and ask Anthropic'}))
  expect(await screen.findByText(/A readiness probe/)).toBeVisible()
  expect(screen.getByText('Model interpretation · unverified')).toBeVisible()
  const log=screen.getByRole('log')
  expect(within(log).queryByRole('button')).toBeNull()
  fireEvent.change(screen.getByRole('textbox',{name:'Follow-up question'}),{target:{value:'Which check next?'}})
  fireEvent.click(screen.getByRole('button',{name:'Send to Anthropic'}))
  await waitFor(()=>expect(within(log).getAllByText(/A readiness probe/)).toHaveLength(2))
  const turns=fetcher.mock.calls.filter(([url])=>url.endsWith('/turn')).map(([,init])=>JSON.parse(String(init?.body)))
  expect(turns).toEqual([{question:'Why the discrepancy?',consent:true,decision:'first-only'},{question:'Which check next?',consent:true}])
  expect(fetcher.mock.calls.some(([url])=>url.includes('/evidence/'))).toBe(false)
  fireEvent.click(within(screen.getByRole('region',{name:'Snapshot evidence'})).getByText('View source'))
  expect(await screen.findByText(/approved source/)).toBeVisible()
  expect(JSON.stringify([sessionStorage,localStorage])).not.toContain('discrepancy')
  fireEvent.click(screen.getByText('Close'))
  expect(screen.queryByRole('log')).toBeNull()
  expect(screen.queryByText(/approved source/)).toBeNull()
})
it('sends a multiline draft as one line: line breaks become spaces at submission only', async()=>{
  const {end,fetcher}=setup()
  render(<ObservedAsk endSession={end}/>)
  const input=await screen.findByRole('textbox',{name:'Your question'})
  fireEvent.change(input,{target:{value:'Why the\ndiscrepancy?\n\n\tSince when?'}})
  expect(input).toHaveValue('Why the\ndiscrepancy?\n\n\tSince when?')
  fireEvent.click(screen.getByRole('button',{name:'Approve and ask Anthropic'}))
  await screen.findByText(/A readiness probe/)
  const [body]=fetcher.mock.calls.filter(([url])=>url.endsWith('/turn')).map(([,init])=>JSON.parse(String(init?.body)))
  expect(body.question).toBe('Why the discrepancy? Since when?')
  expect([...body.question].some(char=>char.charCodeAt(0)<32||char.charCodeAt(0)===127)).toBe(false)
})
it('purges immediately on session replacement and ignores a late prior answer', async()=>{
  const {end,events,fetcher,reply,proposal}=setup()
  render(<ObservedAsk endSession={end}/>)
  fireEvent.change(await screen.findByLabelText('Your question'),{target:{value:'First session only'}})
  fireEvent.click(screen.getByText('Approve and ask Anthropic'))
  await screen.findByText(/A readiness probe/)
  let resolve!: (value:Response)=>void
  fetcher.mockImplementationOnce(()=>new Promise<Response>(done=>{resolve=done}))
  fireEvent.change(screen.getByLabelText('Follow-up question'),{target:{value:'What next?'}})
  fireEvent.click(screen.getByText('Send to Anthropic'))
  cookie='b'.repeat(48)
  act(()=>events.dispatchEvent(new Event('change')))
  expect(screen.queryByText('First session only')).toBeNull()
  await act(async()=>resolve(reply({...proposal,messages:[{}, {text:'late prior answer'}]})))
  expect(screen.queryByText('late prior answer')).toBeNull()
  expect(end).not.toHaveBeenCalled()
})

it('handles only current-session HTTP 401 and never turns a 403 into a logout', async()=>{
  const {fetcher,end}=setup()
  fetcher.mockResolvedValueOnce(new Response(null,{status:403}))
  const view=render(<ProductHub endSession={end}/>)
  await screen.findByText(/unavailable for this session/)
  expect(end).not.toHaveBeenCalled()
  view.unmount()
  fetcher.mockResolvedValueOnce(new Response(null,{status:401}))
  render(<ObservedAsk endSession={end}/>)
  await waitFor(()=>expect(end).toHaveBeenCalledOnce())
})

it('drops an answer on hide, aborts inference and keeps the transcript closed after resume',async()=>{
  const {end,fetcher,reply,proposal}=setup()
  render(<ObservedAsk endSession={end}/>)
  fireEvent.change(await screen.findByLabelText('Your question'),{target:{value:'Ready?'}})
  fireEvent.click(screen.getByText('Approve and ask Anthropic'))
  await screen.findByText('2 ready')
  let resolve!: (value:Response)=>void
  fetcher.mockImplementationOnce(()=>new Promise<Response>(done=>{resolve=done}))
  fireEvent.change(screen.getByLabelText('Follow-up question'),{target:{value:'What next?'}})
  fireEvent.click(screen.getByText('Send to Anthropic'))
  const pending = fetcher.mock.calls.at(-1)?.[1]?.signal
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true)
  act(()=>document.dispatchEvent(new Event('visibilitychange')))
  expect(pending?.aborted).toBe(true)
  hidden.mockReturnValue(false)
  act(()=>document.dispatchEvent(new Event('visibilitychange')))
  await act(async()=>resolve(reply({...proposal,messages:[{}, {text:'late prior answer'}]})))
  expect(screen.queryByRole('log')).toBeNull()
  expect(screen.queryByText('2 ready')).toBeNull()
  expect(screen.getByText('Start new investigation')).toBeVisible()
})

it('shares the WP15 composer without enabling fixture requests in the regular workflow',async()=>{
  const {default:GovernedFixture}=await import('./aiHub/GovernedFixture')
  const original=location.hash
  window.history.replaceState({},'','#/ask-okai')
  const {end,fetcher}=setup()
  const expires=Date.now()+25000
  fetcher.mockImplementation(async (path,init)=>{
    expect(path).toBe('/__wp15')
    const action=new Headers(init?.headers).get('x-wp15-action')
    if(action==='ask') return Response.json({state:'pending',limit:3,result:'fixture',nonce:'test',expires,
      action:'read_investigation_evidence',target:['okai-wp06-a','okai-diagnostics-synthetic','wp14-history']})
    return Response.json({state:'observed',expires,support:['support'],counter:['counter'],
      text:action==='approve'?'Fixture answer':'Fixture follow-up'})
  })
  const view=render(<GovernedFixture onAccessDenied={end}/>)
  try {
    fireEvent.change(screen.getByLabelText('Your question'),{target:{value:'What happened?'}})
    fireEvent.click(screen.getByText('Ask OK AI'))
    fireEvent.click(await screen.findByText('Approve one read'))
    await screen.findByText('Fixture answer')
    fireEvent.change(screen.getByLabelText('Follow-up question'),{target:{value:'And later?'}})
    fireEvent.click(screen.getByText('Send'))
    expect(await screen.findByText('Fixture follow-up')).toBeVisible()
    expect(screen.getByText('Counter-evidence')).toBeVisible()
  } finally {
    view.unmount()
    window.history.replaceState({},'',original||'/')
  }
})

it('starts general discussion with empty state, a separate approval and no snapshot or old transcript',async()=>{
  const {end,fetcher,proposal,reply}=setup()
  render(<ObservedAsk endSession={end}/>)
  fireEvent.change(await screen.findByLabelText('Your question'),{target:{value:'Previous investigation'}})
  fireEvent.click(screen.getByText('Approve and ask Anthropic'))
  await screen.findByText('2 ready')
  fireEvent.click(screen.getByText('View source'))
  await screen.findByText(/approved source/)
  const fresh = {...proposal,id:'inv-fresh',decision:'fresh',evidenceMode:'general',target:undefined,expires:Date.now()+500000}
  fetcher.mockResolvedValueOnce(reply({scenarios:[{guidanceId:'provider-sample-guidance'}]}))
    .mockResolvedValueOnce(reply(fresh))
    .mockResolvedValueOnce(reply({id:fresh.id,expires:fresh.expires,messages:[
      {question:'Explain rollouts',kind:'guidance',text:'Rollouts gradually replace Pods.'},
    ]}))
  fireEvent.click(screen.getByRole('button',{name:'General discussion'}))
  expect(screen.queryByText('Previous investigation')).toBeNull()
  expect(screen.queryByText(/approved source/)).toBeNull()
  await screen.findByRole('button',{name:'General discussion',pressed:true})
  expect(screen.getByText(/General discussion uses no snapshot/)).toBeVisible()
  expect(screen.queryByText('2 ready')).toBeNull()
  expect(screen.queryByLabelText('Investigation target')).toBeNull()
  expect(screen.queryByRole('log')).toBeNull()
  expect(screen.getByText(/Access · 8:/)).toBeVisible()
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({scenarioId:'provider-sample-guidance'})
  fireEvent.change(screen.getByLabelText('Your question'),{target:{value:'Explain rollouts'}})
  fireEvent.click(screen.getByText('Approve and ask Anthropic'))
  await screen.findByText('Rollouts gradually replace Pods.')
  expect(screen.queryByText('View source')).toBeNull()
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({decision:'fresh',consent:true,question:'Explain rollouts'})
  expect(fetcher.mock.calls.at(-1)?.[0]).toMatch(/inv-fresh\/turn$/)
  expect(screen.getByRole('button',{name:'This workload'})).toBeEnabled()
})

it('offers a fresh discussion after the observation expires, without auto-sending or restoring a late answer', async()=>{
  const {end,fetcher,proposal,reply}=setup()
  const now=Date.now()
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance']})
  try {
    await act(async()=>{render(<ObservedAsk endSession={end}/>)})
    fireEvent.change(screen.getByLabelText('Your question'),{target:{value:'Old question'}})
    await act(async()=>{fireEvent.click(screen.getByText('Approve and ask Anthropic'))})
    expect(screen.getByText('2 ready')).toBeVisible()
    let finish!: (value:Response)=>void
    fetcher.mockImplementationOnce(()=>new Promise<Response>(done=>{finish=done}))
    fireEvent.change(screen.getByLabelText('Follow-up question'),{target:{value:'Old follow up'}})
    fireEvent.click(screen.getByText('Send to Anthropic'))
    await act(async()=>{await vi.advanceTimersByTimeAsync(proposal.expires-now+10)})
    await act(async()=>finish(reply({...proposal,messages:[{}, {text:'Late response'}]})))
    expect(screen.queryByRole('log')).toBeNull()
    expect(screen.queryByText('2 ready')).toBeNull()
    expect(screen.queryByText('Late response')).toBeNull()
    expect(screen.getByRole('button',{name:'General discussion'})).toBeEnabled()
    expect(fetcher.mock.calls.filter(([url])=>url.endsWith('/investigations'))).toHaveLength(1)
  } finally { vi.useRealTimers() }
})
