import '../okAiHub.css'
import './aiHub.css'

// OK AI Hub landing when this installation has no usable OKAI backend. Static: it calls no API, shows no sample data
// and offers no action that would need the backend. The live Hub replaces it once the server enables OKAI
// (deployment policy) and the session-bound readiness probe answers.
export type OkAiAvailability = 'not-configured' | 'unavailable'

const CAPABILITIES = [
  { title: 'Ask OKAI', description: 'Discuss one opted-in Deployment using its observed, read-only Kubernetes state.' },
  { title: 'Verified sources', description: 'Every answer links the observations it is based on, so you can check them.' },
  { title: 'Governed models', description: 'A private model, or an approved hosted profile that receives synthetic data only. A Super Admin chooses it in Settings.' },
  { title: 'Investigation history', description: 'Summaries of the investigations started in your session.' },
] as const

export default function OkAiNotConnected({ availability, onRetry }: { availability: OkAiAvailability; onRetry: () => void }) {
  const configured = availability === 'unavailable'
  return <section className="okai-hub" aria-labelledby="okai-hub-title">
    <header className="page-title"><div>
      <p className="eyebrow">Intelligence</p>
      <h1 id="okai-hub-title">OK AI Hub</h1>
    </div></header>
    <article className="panel okai-hub-card" aria-labelledby="okai-connection">
      <header>
        <h2 id="okai-connection">Connection</h2>
        <span className="okai-hub-status okai-hub-status--unavailable">{configured ? 'Not connected' : 'Not configured'}</span>
      </header>
      <p>{configured
        ? 'OK AI is enabled for this installation, but its investigation service did not answer for this session. No investigation can start until it does.'
        : 'OK AI is not enabled for this installation. The Console works fully without it; nothing is installed or enabled automatically.'}</p>
      {configured && <div className="okai-hub-actions"><button type="button" className="secondary-button okai-hub-action" onClick={onRetry}>Check again</button></div>}
    </article>
    <section className="panel" aria-labelledby="okai-capabilities">
      <h2 id="okai-capabilities">What OK AI provides</h2>
      <ul className="okai-capability-list">
        {CAPABILITIES.map(item => <li key={item.title}><strong>{item.title}</strong> <span>{item.description}</span></li>)}
      </ul>
    </section>
    <section className="panel" aria-labelledby="okai-setup">
      <h2 id="okai-setup">Set up OK AI (Super Admin)</h2>
      {configured
        ? <p>Check that the Console reaches the configured model endpoint and the observed-state Producer, and that the
          opted-in Deployment still exists. Then check again.</p>
        : <>
          <p>OK AI is enabled declaratively in the Helm values (or GitOps), then rolled out:</p>
          <ul>
            <li><code>okai.enabled: true</code> with one Console replica</li>
            <li>An approved model profile in <code>okai.profiles</code>, with <code>okai.management</code> set to <code>deployment</code> or <code>console</code></li>
            <li>The provider credentials: <code>okai.existingSecret</code> (API key) or, for Ollama, <code>okai.clientTlsSecret</code></li>
            <li>The opted-in workload: <code>okai.namespace</code>, <code>okai.deployment</code> and their UIDs, plus <code>producer.clusterUid</code></li>
          </ul>
          <p>The chart README, section “Opt-in Ask OKAI”, lists every value.</p>
        </>}
      <div className="okai-hub-actions"><a className="primary-button okai-hub-action" href="#/settings/ok-ai">Open OK AI Settings</a></div>
    </section>
  </section>
}
