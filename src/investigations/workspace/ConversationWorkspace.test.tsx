import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationWorkspace, type ConversationWorkspaceProps } from './ConversationWorkspace'
import source from './ConversationWorkspace.tsx?raw'

afterEach(cleanup)

const base = (overrides: Partial<ConversationWorkspaceProps> = {}): ConversationWorkspaceProps => ({
  phase: 'ready', evidenceMode: 'observed', messages: [], followUpsLeft: 20, draft: '',
  disclosure: 'Each send shares your question, recent turns and snapshot comparisons with the private model. Do not enter secrets.',
  target: { cluster: 'ok-console-demo', namespace: 'demo', workload: { name: 'sample' } },
  provider: { provider: 'ollama', model: 'gpt-oss:20b', endpoint: 'https://ollama.internal' },
  onDraftChange: vi.fn(), onSend: vi.fn(), onCancel: vi.fn(), onClose: vi.fn(), onToggleSource: vi.fn(), onRestart: vi.fn(), ...overrides,
})
function Controlled(props: ConversationWorkspaceProps) {
  const [draft, setDraft] = useState(props.draft)
  return <ConversationWorkspace {...props} draft={draft} onDraftChange={setDraft}/>
}

describe('conversational Ask OKAI workspace (presentation only)', () => {
  it('shows the Hub context, model, approval and the controller disclosure before the first question', () => {
    const props = base()
    render(<Controlled {...props}/>)
    expect(screen.getByRole('link', { name: 'OK AI Hub' })).toHaveAttribute('href', '#/ok-ai')
    expect(within(screen.getByLabelText('Investigation target')).getByText('demo')).toBeInTheDocument()
    expect(screen.getByText(/Approval required\./).closest('p')).toHaveTextContent(/Ollama · gpt-oss:20b/)
    expect(screen.getByText(props.disclosure!)).toBeInTheDocument()
    expect(screen.queryByRole('log')).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'Your question' }), { target: { value: 'How many replicas?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and ask Ollama' }))
    expect(props.onSend).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it('sends with Enter, keeps Shift+Enter for a new line and stops at the turn limit', () => {
    const props = base({ messages: [{ question: 'q1', text: 'a1', kind: 'interpretation' }], followUpsLeft: 2 })
    render(<Controlled {...props}/>)
    const box = screen.getByRole('textbox', { name: 'Follow-up question' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(props.onSend).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'since when?' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(props.onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(props.onSend).toHaveBeenCalledOnce()
    cleanup()
    render(<ConversationWorkspace {...base({ messages: [{ question: 'q1', text: 'a1', kind: 'interpretation' }], followUpsLeft: 0 })}/>)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText(/reached its turn limit/)).toBeInTheDocument()
  })

  it('keeps evidence outside the log: one source on the verified observation, plain unverified model text', () => {
    const props = base({ observation: { text: '1 of 1 replicas ready', qualification: 'One snapshot.', citations: ['replicas'] },
      messages: [{ question: 'q', text: '<b>steady</b>', kind: 'interpretation' }, { question: 'why?', text: 'Not enough evidence.', kind: 'abstention' }] })
    render(<ConversationWorkspace {...props}/>)
    const log = screen.getByRole('log')
    expect(within(log).queryByRole('button')).toBeNull()
    expect(within(log).getByText('<b>steady</b>')).toBeInTheDocument()
    expect(within(log).getByText('Model interpretation · unverified')).toBeInTheDocument()
    expect(within(log).getByText('Model declined')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('region', { name: 'Snapshot evidence' })).getByRole('button', { name: 'View source' }))
    expect(props.onToggleSource).toHaveBeenCalledOnce()
    cleanup()
    render(<ConversationWorkspace {...base({ observation: { text: 'o', citations: ['replicas'] }, source: '<img src=x onerror=alert(1)>' })}/>)
    expect(screen.getByLabelText('Replica snapshot source').textContent).toBe('<img src=x onerror=alert(1)>')
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByRole('button', { name: 'Hide source' })).toHaveAttribute('aria-expanded', 'true')
    cleanup()
    const verified = JSON.stringify({ id: 'replicas', source: { producer: 'https://observer.example.test', target: { namespace: 'demo', workload: { name: '<b>x</b>' } } } })
    render(<ConversationWorkspace {...base({ observation: { text: 'o', citations: ['replicas'] }, source: verified })}/>)
    const rows = screen.getByLabelText('Replica snapshot source')
    expect(within(rows).getByText('source.target.workload.name').nextSibling).toHaveTextContent('<b>x</b>')
    expect(within(rows).getByText('source.producer')).toBeInTheDocument()
    expect(document.querySelector('b')).toBeNull()
  })

  it('shows the pending question while waiting, with cancel, and disables the composer', () => {
    const props = base({ phase: 'waiting', draft: 'still pending?', evidenceMode: 'sample', provider: { provider: 'anthropic', model: 'm' },
      messages: [{ question: 'q', text: 't', kind: 'interpretation' }] })
    render(<ConversationWorkspace {...props}/>)
    expect(within(screen.getByRole('log')).getByText('still pending?')).toBeInTheDocument()
    expect(screen.getByText('Waiting for the model…')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Follow-up question' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(props.onCancel).toHaveBeenCalledOnce()
  })

  it('shows every ending with the controller notice, no transcript and a fresh start', () => {
    for (const [phase, title] of [['expired', 'Conversation expired'], ['unavailable', 'Ask OKAI is unavailable'], ['closed', 'Conversation closed']] as const) {
      cleanup()
      const ended = base({ phase, notice: 'Investigation closed while hidden.', messages: [{ question: 'secret question', text: 'a' }] })
      render(<ConversationWorkspace {...ended}/>)
      expect(screen.getByRole('status')).toHaveTextContent(title)
      expect(screen.getByRole('status')).toHaveTextContent('Investigation closed while hidden.')
      expect(screen.queryByRole('log')).toBeNull()
      expect(screen.queryByText('secret question')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Start new investigation' }))
      expect(ended.onRestart).toHaveBeenCalled()
    }
  })

  it('offers the conversation mode as one header switch that starts a new conversation', () => {
    const onGeneral = vi.fn(), onRestart = vi.fn()
    render(<ConversationWorkspace {...base({ onGeneral, onRestart })}/>)
    const mode = screen.getByRole('group', { name: 'Conversation mode' })
    expect(within(mode).getByRole('button', { name: 'This workload' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(mode).getByRole('button', { name: 'This workload' })).toBeDisabled()
    fireEvent.click(within(mode).getByRole('button', { name: 'General discussion' }))
    expect(onGeneral).toHaveBeenCalledOnce()
    expect(screen.getByText(/Switching starts a new conversation and clears this one\./)).toBeInTheDocument()
    cleanup()
    render(<ConversationWorkspace {...base({ onGeneral, onRestart, phase: 'waiting', evidenceMode: 'general' })}/>)
    for (const button of within(screen.getByRole('group', { name: 'Conversation mode' })).getAllByRole('button')) expect(button).toBeDisabled()
  })

  it('holds no authority: no requests, storage, cookies or HTML injection', () => {
    expect(source).not.toMatch(/fetch\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB|document\.cookie|dangerouslySetInnerHTML/)
  })
})
