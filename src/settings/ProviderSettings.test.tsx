import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ProviderSettings } from './ProviderSettings'

vi.mock('../auth/authClient', () => ({ csrfToken: () => 'test-only' }))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('uses only approved selections, clears keys on submission and does not persist in browser storage', async () => {
  const profiles = [
    {provider:'ollama',endpoint:'https://model.qa.svc',model:'local'},
    {provider:'openai',endpoint:'https://api.openai.com',model:'one'},
    {provider:'openai',endpoint:'https://api.openai.com',model:'two'},
  ]
  const state = {profiles,mode:'console',active:profiles[0],revision:'first',keyConfigured:false}
  const changed=vi.fn()
  const submit=vi.fn(async (_url:string, init?:RequestInit) => {
    if (init?.method !== 'POST') return Response.json(state)
    const input=JSON.parse(String(init.body))
    return Response.json(input.action==='save' ? {...state,active:profiles[2],keyConfigured:true,revision:'next'}:state)
  })
  vi.stubGlobal('fetch',submit)
  render(<ProviderSettings changed={changed} endSession={vi.fn()}/>)
  fireEvent.change(await screen.findByRole('combobox',{name:'Provider'}),{target:{value:'openai'}})
  fireEvent.change(screen.getByRole('combobox',{name:'Model'}),{target:{value:'two'}})
  const field=screen.getByLabelText('API key') as HTMLInputElement
  const canary=crypto.randomUUID()
  fireEvent.change(field,{target:{value:canary}})
  fireEvent.click(screen.getByRole('button',{name:'Save and activate'}))
  expect(field.value).toBe('')
  await waitFor(()=>expect(changed).toHaveBeenCalledOnce())
  const sent=JSON.parse(String(submit.mock.calls.at(-1)?.[1]?.body))
  expect(sent.provider).toBe('openai')
  expect(sent.model).toBe('two')
  expect(sent.key===canary).toBe(true)
  expect([document.body.innerHTML, JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(item=>item.includes(canary))).toBe(false)
  expect(screen.getByText(/OpenAI \/ two/)).toBeInTheDocument()
})
