import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Settings } from './Settings'
import { AI_PROVIDERS, type AiProvider } from './aiProviders'
import settingsSource from './Settings.tsx?raw'
import providersSource from './aiProviders.ts?raw'

afterEach(cleanup)

describe('platform Settings: OK AI (UI foundation)', () => {
  it('designs for the four provider families and exposes only those OKAI supports', () => {
    expect(AI_PROVIDERS.map(provider => provider.id)).toEqual(['anthropic', 'openai', 'ollama', 'openai-compatible'])
    render(<Settings/>)
    const provider = screen.getByRole('combobox', { name: 'Provider' })
    expect(within(provider).getAllByRole('option').map(option => option.textContent)).toEqual(
      AI_PROVIDERS.filter(item => item.supportedByOkai).map(item => item.name))
  })

  it('changes nothing yet: every control is disabled, the deployment stays authoritative, only a Super Admin will configure', () => {
    render(<Settings/>)
    expect(screen.getByRole('heading', { name: 'OK AI' })).toBeInTheDocument()
    expect(screen.getByText('Managed by deployment')).toBeInTheDocument()
    expect(screen.getByText(/configures its provider \(Helm or GitOps\)/)).toHaveTextContent(/Only a Super Admin/)
    for (const control of [...screen.getAllByRole('textbox'), screen.getByRole('combobox'), ...screen.getAllByRole('button')]) expect(control).toBeDisabled()
  })

  it('shows endpoint and a masked, write-only API key field for a supported key-based provider', () => {
    const providers: AiProvider[] = [{ id: 'openai-compatible', name: 'OpenAI-compatible', endpoint: 'required', apiKey: true, supportedByOkai: true }]
    const { container } = render(<Settings providers={providers}/>)
    expect(screen.getByRole('textbox', { name: 'API endpoint' })).toBeInTheDocument()
    const key = container.querySelector('input[name="api-key"]') as HTMLInputElement
    expect(key.type).toBe('password')
    expect(key.value).toBe('')
    expect(key.autocomplete).toBe('new-password')
    expect(screen.getByText(/Write-only\. Stored encrypted on the server, never shown again\./)).toBeInTheDocument()
  })

  it('keeps no provider without OKAI support, and no form when none is supported', () => {
    render(<Settings providers={AI_PROVIDERS.map(item => ({ ...item, supportedByOkai: false }))}/>)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText('This Console release supports no OK AI provider.')).toBeInTheDocument()
  })

  it('never touches browser storage or the network', () => {
    const source = `${settingsSource}\n${providersSource}`
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|\bfetch\(/)
    render(<Settings/>)
    fireEvent.submit(screen.getByRole('button', { name: 'Save' }).closest('form') as HTMLFormElement)
    expect(localStorage.length + sessionStorage.length).toBe(0)
  })
})
