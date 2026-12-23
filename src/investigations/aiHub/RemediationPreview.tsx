import { SourceLabel } from './labels'

// Future human-in-the-loop remediation. Illustrative only: diagnostics produce no executable action today.
const PROPOSAL = `proposedChange:
  kind: Deployment
  name: example-api
  patch: + spec.template.spec.containers[0].env[CONFIG_URL]
  actionClass: config.env.restore
  executionStatus: not_executed   # proposal only
  authority: ok-control-plane/single-use`

export function RemediationPreview() {
  return <>
    <div className="okai-banner" data-tone="info" role="note">
      <div><strong>Illustrative example</strong>
        <span>OK AI diagnostics produce no executable actions today. The content below is not generated from an investigation result.</span></div>
      <SourceLabel kind="mock"/>
    </div>
    <section className="panel okai-remediation" aria-labelledby="okai-remediation-title">
      <div className="okai-section-head">
        <div><p className="eyebrow">Recommended remediation</p><h2 id="okai-remediation-title">Restore the removed configuration value</h2></div>
        <SourceLabel kind="future">Future · human-approved</SourceLabel>
      </div>
      <div className="okai-recommendation">
        <div><strong>R1 · Re-add the CONFIG_URL environment variable</strong><span className="okai-status" data-tone="warning">eligible · not executed</span></div>
        <div><span>Action class <code>config.env.restore</code> · reversible · blast radius 1 Deployment</span><span className="okai-status">advisory</span></div>
      </div>
      <div className="okai-banner" data-tone="info">
        <div><strong>How approval will work</strong>
          <span>OK AI proposes. A person reviews the exact change and approves it. The OK Control Plane executes it with single-use authority and independent verification. The diagnostics provider has no write authority.</span></div>
      </div>
      <dl className="okai-review-grid">
        <div><dt>Target</dt><dd>example-cluster / example / example-api</dd></div>
        <div><dt>Change</dt><dd>+ env CONFIG_URL</dd></div>
        <div><dt>Authority</dt><dd>OK Control Plane · single-use</dd></div>
        <div><dt>Verification</dt><dd>Independent observer</dd></div>
      </dl>
      <pre className="okai-proposal" aria-label="Proposed change" tabIndex={0}>{PROPOSAL}</pre>
      <div className="okai-banner" data-tone="danger">
        <div><strong>NO-GO conditions</strong>
          <span>Unverified evidence, a changed payload digest, expanded authority, a stale observation or a target mismatch prevents execution. The executor receives no cluster-admin role, raw kubeconfig or secret value.</span></div>
      </div>
      <label className="okai-confirm"><input type="checkbox" disabled/> I have reviewed this exact change and its authority. <SourceLabel kind="future"/></label>
      <div className="okai-actions">
        <button type="button" className="primary-button" disabled>Approve and execute</button>
        <a className="secondary-button" href="#/ok-ai">Back to OK AI Hub</a>
      </div>
      <p className="okai-empty">Available today: copy a proposal into a reviewed change and apply it through the existing change process.</p>
    </section>
  </>
}
