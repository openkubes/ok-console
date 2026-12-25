import { useState } from 'react'
import { PageHeader } from '../ui/PageHeader'
import { EFFECT_LABEL, GITOPS_SKILLS_TARGET_RELEASE, PREVIEW_SKILLS, STEPS, type Filter } from './gitOpsSkills'
import './gitOpsSkills.css'

// GitOps and Skills · roadmap preview (OK-270 Track A, founder GO 2026-12-25). Informational only: this page runs
// nothing, reads no data, calls no API and needs no permission beyond being signed in. The functional version (Track B)
// replaces it once it is separately authorized.
const FILTERS: ReadonlyArray<[Filter, string]> = [['all', 'All'], ['read-only', 'Read-only'], ['changes-state', 'Changes state']]

export function PlannedBadge() {
  return <span className="roadmap-badge roadmap-badge-planned">Planned</span>
}

export function GitOpsSkillsPreview() {
  const [filter, setFilter] = useState<Filter>('all')
  const skills = PREVIEW_SKILLS.filter(skill => filter === 'all' || skill.effect === filter)
  return <div className="roadmap-page">
    <PageHeader eyebrow="Roadmap preview" title="GitOps and Skills"
      description="Versioned, reviewable skills for developers and platform operators. OK AI helps you pick the right skill, the skill defines exactly what runs, Git declares every change, OpenKubes carries it out, and each run leaves evidence."/>
    <div className="roadmap-badges"><PlannedBadge/><span className="roadmap-badge roadmap-badge-target">Target release: {GITOPS_SKILLS_TARGET_RELEASE}</span></div>

    <div className="roadmap-note" role="note"><strong>Preview only.</strong> Nothing on this page runs, connects to Git or changes your clusters. Capabilities, names and timing may change before release.</div>

    <section className="roadmap-section" aria-labelledby="roadmap-how">
      <h2 id="roadmap-how">How it will work</h2>
      <ol className="roadmap-steps">{STEPS.map(([title, text], index) => <li key={title}><strong>{index + 1} · {title}</strong><span>{text}</span></li>)}</ol>
    </section>

    <section className="roadmap-section" aria-labelledby="roadmap-kinds">
      <h2 id="roadmap-kinds">Two kinds of skill</h2>
      <div className="roadmap-kinds">
        <article><header><span className="roadmap-badge roadmap-badge-read-only">Read-only</span><h3>Inspect and explain</h3></header>
          <ul><li>Never changes cluster state, and needs no Git commit</li><li>Runs with your own access: you see only what you may already see</li><li>Ends with findings and an evidence record you can share</li></ul></article>
        <article><header><span className="roadmap-badge roadmap-badge-changes-state">Changes state</span><h3>Propose, approve, verify</h3></header>
          <ul><li>Shows the exact change before anything happens</li><li>Delivered through Git where GitOps is set up, always with a person&apos;s approval</li><li>Checked against the observed state afterwards, with a rollback path</li></ul></article>
      </div>
    </section>

    <section className="roadmap-section" aria-labelledby="roadmap-skills">
      <div className="roadmap-section-head"><h2 id="roadmap-skills">Representative skills</h2>
        <div className="roadmap-filters" role="group" aria-label="Filter skills">{FILTERS.map(([id, label]) =>
          <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}</div></div>
      <ul className="roadmap-skills" aria-label="Representative skills">{skills.map(skill => <li key={skill.name}><article aria-labelledby={`roadmap-skill-${skill.effect}-${skill.name.replace(/\W+/g, '-').toLowerCase()}`}>
        <header><h3 id={`roadmap-skill-${skill.effect}-${skill.name.replace(/\W+/g, '-').toLowerCase()}`}>{skill.name}</h3><span className={`roadmap-badge roadmap-badge-${skill.effect}`}>{EFFECT_LABEL[skill.effect]}</span></header>
        <p>{skill.text}</p>
        <p className="roadmap-verified"><strong>Verified by</strong> {skill.verifiedBy}</p>
      </article></li>)}</ul>
    </section>

    <section className="roadmap-section" aria-labelledby="roadmap-built">
      <h2 id="roadmap-built">Built on what you already use</h2>
      <ul className="roadmap-built">
        <li><strong>OK AI</strong><span>Suggests skills and explains results.</span></li>
        <li><strong>Access</strong><span>Your Viewer or Editor access decides what a skill may read or propose.</span></li>
        <li><strong>GitOps</strong><span>Changes flow through your repositories when GitOps is set up, with or without OK AI.</span></li>
        <li><strong>Evidence &amp; Audit</strong><span>Every run is recorded with what was checked and why.</span></li>
      </ul>
    </section>

    <p className="roadmap-footer">Planned for OpenKubes Console {GITOPS_SKILLS_TARGET_RELEASE}. This preview is informational and has no effect on your platform.</p>
  </div>
}
