import { SourceLabel } from './labels'

// Design preview. Nothing here reads or writes configuration, and no credential is ever rendered.
const PROFILES = [
  {
    id: 'private', title: 'Private (in-cluster)', state: 'Local development profile', tone: undefined,
    summary: 'Inference runs next to the platform. Target data stays in the cluster. CPU-capable operation is retained.',
    rows: [['Endpoint', 'In-cluster service reference'], ['Model', 'Pinned by digest'], ['Credential', 'Managed by the platform'], ['Data release', 'Stays in cluster']],
    source: 'mock' as const,
  },
  {
    id: 'hosted', title: 'Hosted', state: 'Used for the recorded qualification', tone: 'success',
    summary: 'An approved hosted endpoint. Sending target context outside the cluster requires a separate data-release approval.',
    rows: [['Endpoint', 'Approved endpoint only'], ['Model', 'Pinned model version'], ['Credential', 'Secret reference · never displayed'], ['Data release', 'Separate approval required']],
    source: 'recorded' as const,
  },
] as const

export function ModelProfiles() {
  return <>
    <div className="okai-banner" data-tone="info" role="note">
      <div><strong>Design preview · administrators only</strong>
        <span>Nothing on this page is saved or applied. Provider names, keys, secrets and model reasoning are never shown to operators.</span></div>
      <SourceLabel kind="mock"/>
    </div>
    <fieldset className="okai-profiles" disabled>
      <legend className="sr-only">Model profile</legend>
      {PROFILES.map((profile) => <label className="panel okai-profile" key={profile.id} data-profile={profile.id}>
        <span className="okai-profile-head">
          <input type="radio" name="okai-profile" value={profile.id} defaultChecked={profile.id === 'hosted'}/>
          <strong>{profile.title}</strong>
          <span className="okai-status" data-tone={profile.tone}>{profile.state}</span>
        </span>
        <span className="okai-profile-summary">{profile.summary}</span>
        <span className="okai-profile-rows">{profile.rows.map(([name, value]) => <span key={name}><span>{name}</span><span className="okai-mono">{value}</span></span>)}</span>
        <SourceLabel kind={profile.source}/>
      </label>)}
    </fieldset>
    <div className="okai-banner" data-tone="warning" role="note">
      <div><strong>Data-release boundary</strong>
        <span>A hosted profile receives only the approved, target-scoped observations. It stays disabled until a data-release authorization for that caller, target and duration is approved. Revoking the authorization stops new investigations.</span></div>
    </div>
    <div className="okai-actions">
      <button type="button" className="primary-button" disabled>Save profile</button>
      <button type="button" className="secondary-button" disabled>Test connection (read-only)</button>
      <SourceLabel kind="future"/>
    </div>
  </>
}
