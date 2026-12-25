import { ProviderSettings } from './ProviderSettings'
import { useState } from 'react'
import { PageHeader } from '../ui/PageHeader'
import { AI_PROVIDERS, type AiProvider, type AiProviderId } from './aiProviders'

// Platform-wide Settings: they apply to the whole Console installation, never to the selected cluster.
//
// OK AI (UI foundation). The provider itself is OKAI's (Codex-owned); the Console does not implement a provider.
// Until the OKAI configuration contract and its security and integration gates are met, this page only presents the
// configuration and changes nothing: OKAI's provider comes from its deployment (GitOps), which stays authoritative.
// When it becomes functional: only a Super Admin can change it, the server authorizes every change, and an API key
// is write-only. It goes to the server, which stores it encrypted, and is never returned, logged or kept in the browser.
const SECTIONS = [{ id: 'ok-ai', label: 'OK AI', caption: 'AI provider & model' }] as const

export function Settings({ providers = AI_PROVIDERS, management }: { providers?: readonly AiProvider[]; management?: { changed: () => void; endSession: () => void } }) {
  return <>
    <PageHeader eyebrow="Platform" title="Settings" description="Settings for this Console installation. They apply to every cluster."/>
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="Settings sections">
        {SECTIONS.map(section => <a key={section.id} href={`#/settings/${section.id}`} aria-current="page" className="active">
          <strong>{section.label}</strong><small>{section.caption}</small></a>)}
      </nav>
      {management ? <ProviderSettings {...management}/> : <OkAiSettings providers={providers.filter(provider => provider.supportedByOkai)}/>}
    </div>
  </>
}

function OkAiSettings({ providers }: { providers: readonly AiProvider[] }) {
  const [providerId, setProviderId] = useState(providers[0]?.id)
  const provider = providers.find(item => item.id === providerId)
  return <section className="panel settings-panel" aria-labelledby="settings-ok-ai-title">
    <div className="panel-title">
      <div><span className="eyebrow">Super Admin</span><h2 id="settings-ok-ai-title">OK AI</h2></div>
      <span className="status status-unknown" aria-label="Connection status: managed by the OK AI deployment">Managed by deployment</span>
    </div>
    <p className="capability-preview-note"><strong>Configuration from the Console is not available yet</strong>
      <span>The OK AI deployment configures its provider (Helm or GitOps). Console configuration follows once the OK AI configuration
        contract has passed its security and integration review. Only a Super Admin will be able to change it.</span></p>
    {providers.length === 0
      ? <p>This Console release supports no OK AI provider.</p>
      : <form className="settings-form" onSubmit={event => event.preventDefault()}>
        <fieldset disabled aria-describedby="settings-ok-ai-keys">
          <legend>Connection</legend>
          <div className="form-grid">
            <label><span>Provider</span>
              <select value={providerId} onChange={event => setProviderId(event.target.value as AiProviderId)}>
                {providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>
            <label><span>Model</span><input name="model" autoComplete="off" placeholder="Set by the OK AI deployment"/></label>
            {provider?.endpoint === 'required' && <label><span>API endpoint</span>
              <input name="endpoint" type="url" autoComplete="off" placeholder="https://…"/></label>}
            {provider?.apiKey && <label><span>API key</span>
              <input name="api-key" type="password" autoComplete="new-password" placeholder="Not set"/>
              <small>Write-only. Stored encrypted on the server, never shown again.</small></label>}
          </div>
          <p id="settings-ok-ai-keys" className="settings-hint">API keys never reach the browser after they are saved, and nothing here is kept in browser storage.</p>
          <div className="settings-actions">
            <button type="button" className="secondary-button">Test connection</button>
            <button type="submit" className="primary-button">Save</button>
          </div>
        </fieldset>
      </form>}
  </section>
}
