import './okAiHub.css'

const plannedCapabilities = [
  { title: 'AI Coding', description: 'AI-assisted development with Developer Workspaces and OpenCode.' },
  { title: 'AI Operations', description: 'Human-governed operational proposals, remediation and verification.' },
  { title: 'MCP Toolkit', description: 'Governed connections to MCP servers and tools.' },
]

export default function OkAiHub() {
  return <section className="okai-hub" aria-labelledby="okai-hub-title">
    <header className="page-title"><h1 id="okai-hub-title">OK AI Hub</h1></header>
    <div className="okai-hub-grid">
      <article className="panel okai-hub-card" aria-labelledby="okai-hub-ask">
        <header>
          <h2 id="okai-hub-ask">Ask OKAI</h2>
          <span className="okai-hub-status okai-hub-status--available">Available</span>
        </header>
        <p>Investigate Kubernetes workload symptoms using synthetic evidence.</p>
        <a className="primary-button okai-hub-action" href="#/ask-okai">Open Ask OKAI</a>
      </article>
      {plannedCapabilities.map(({ title, description }, index) => <article className="panel okai-hub-card" key={title} aria-labelledby={`okai-hub-planned-${index}`}>
        <header>
          <h2 id={`okai-hub-planned-${index}`}>{title}</h2>
          <span className="okai-hub-status">Planned</span>
        </header>
        <p>{description}</p>
      </article>)}
    </div>
  </section>
}
