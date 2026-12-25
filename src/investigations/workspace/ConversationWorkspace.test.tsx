import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationWorkspace, type ConversationWorkspaceProps } from './ConversationWorkspace'
import source from './ConversationWorkspace.tsx?raw'

afterEach(cleanup)

const base = (overrides: Partial<ConversationWorkspaceProps> = {}): ConversationWorkspaceProps => ({
  phase: 'ready', evidenceMode: 'observed', messages: [],
  target: { cluster: 'ok-console-demo', namespace: 'demo', workload: { name: 'sample' } },
  provider: { provider: 'ollama', model: 'gpt-oss:20b' },
  onSend: vi.fn(), onCancel: vi.fn(), onOpenCitation: vi.fn(), onRestart: vi.fn(), ...overrides,
})

describe('conversational Ask OKAI workspace (presentation only)', () => {
  it('shows the Hub context, target and an explicit approval on the first question', () => {
    const props = base()
    render(<ConversationWorkspace {...props}/>)
    expect(screen.getByRole('link', { name: 'OK AI Hub' })).toHaveAttribute('href', '#/ok-ai')
    const target = screen.getByLabelText('Investigation target')
    expect(within(target).getByText('demo')).toBeInTheDocument()
    expect(screen.getByText(/Approval required\./).closest('p')).toHaveTextContent(/Ollama · gpt-oss:20b/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Question' }), { target: { value: '  How many replicas?  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and ask' }))
    expect(props.onSend).toHaveBeenCalledWith('How many replicas?')
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('')
  })

  it('sends with Enter, keeps Shift+Enter for a new line, and refuses empty or disallowed sends', () => {
    const props = base({ messages: [{ question: 'q1', text: 'a1', kind: 'interpretation' }], followUpsLeft: 2 })
    render(<ConversationWorkspace {...props}/>)
    const box = screen.getByRole('textbox', { name: 'Follow-up question' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(props.onSend).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'since when?' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(props.onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(props.onSend).toHaveBeenCalledWith('since when?')
    cleanup()
    render(<ConversationWorkspace {...base({ messages: [{ question: 'q1', text: 'a1', kind: 'interpretation' }], followUpsLeft: 0 })}/>)
    expect(screen.getByRole('textbox', { name: 'Follow-up question' })).toBeDisabled()
  })

  it('offers the source only on the verified observation; model text is an unverified interpretation', () => {
    const props = base({ observation: { text: '1 of 1 replicas ready at 21:40 UTC', qualification: 'Describes the approved snapshot only.', citations: ['replicas'] },
      messages: [{ question: 'q', text: 'It looks steady.', kind: 'interpretation', focus: 'replicas' }, { question: 'why?', text: 'Not enough evidence.', kind: 'abstention' }] })
    render(<ConversationWorkspace {...props}/>)
    const observed = screen.getByLabelText('Verified observation')
    expect(observed).toHaveTextContent('1 of 1 replicas ready at 21:40 UTC')
    expect(screen.getAllByRole('button', { name: /View source/ })).toHaveLength(1)
    fireEvent.click(within(observed).getByRole('button', { name: 'View source · Replica snapshot' }))
    expect(props.onOpenCitation).toHaveBeenCalledWith('replicas')
    expect(screen.getByText('OK AI · Interpretation, not verified')).toBeInTheDocument()
    expect(screen.getByText('OK AI · Abstained')).toBeInTheDocument()
    expect(screen.getByText('Focus · replicas')).toBeInTheDocument()
    cleanup()
    render(<ConversationWorkspace {...base({ citation: { id: 'replicas', detail: '<img src=x onerror=alert(1)>' } })}/>)
    expect(screen.getByLabelText('Source replicas').textContent).toBe('<img src=x onerror=alert(1)>')
    expect(document.querySelector('img')).toBeNull()
  })

  it('asks for hosted consent on every send and states what leaves', () => {
    const props = base({ evidenceMode: 'sample', provider: { provider: 'anthropic', model: 'approved-model' }, messages: [{ question: 'q', text: 't', kind: 'interpretation' }] })
    render(<ConversationWorkspace {...props}/>)
    expect(screen.getByText(/Consent for this question\./).closest('p')).toHaveTextContent('Each send shares topic, intent, language and style labels from this and recent questions, plus synthetic comparisons. Your wording and cluster data stay private.')
    expect(screen.getByText('Sample only')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Follow-up question' }), { target: { value: 'and now?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Consent and send' }))
    expect(props.onSend).toHaveBeenCalledWith('and now?')
  })

  it('shows waiting with cancel, and every ending with a fresh start and no composer', () => {
    const props = base({ phase: 'waiting', messages: [{ question: 'q' }] })
    render(<ConversationWorkspace {...props}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(props.onCancel).toHaveBeenCalled()
    for (const [phase, title] of [['expired', 'Conversation expired'], ['denied', 'Access denied'], ['unavailable', 'Ask OKAI is unavailable'], ['closed', 'Conversation closed']] as const) {
      cleanup()
      const ended = base({ phase })
      render(<ConversationWorkspace {...ended}/>)
      expect(screen.getByRole('status')).toHaveTextContent(title)
      expect(screen.queryByRole('textbox')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Start new conversation' }))
      expect(ended.onRestart).toHaveBeenCalled()
    }
  })

  it('holds no authority: no requests, storage, cookies or HTML injection', () => {
    expect(source).not.toMatch(/fetch\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB|document\.cookie|dangerouslySetInnerHTML/)
  })
})
