import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitOpsSkillsPreview } from './GitOpsSkillsPreview'
import { GITOPS_SKILLS_TARGET_RELEASE, PREVIEW_SKILLS } from './gitOpsSkills'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('GitOps and Skills roadmap preview (OK-270 Track A)', () => {
  it('states that it is planned, its tentative target release and that nothing runs', () => {
    render(<GitOpsSkillsPreview/>)
    expect(screen.getByRole('heading', { level: 1, name: 'GitOps and Skills' })).toBeVisible()
    expect(screen.getByText('Planned')).toBeVisible()
    expect(GITOPS_SKILLS_TARGET_RELEASE).toBe('v1.3 (tentative)')
    expect(screen.getByText('Target release: v1.3 (tentative)')).toBeVisible()
    expect(screen.getByRole('note')).toHaveTextContent('Nothing on this page runs, connects to Git or changes your clusters.')
  })

  it('lists the five representative skills and filters read-only from state-changing ones', () => {
    render(<GitOpsSkillsPreview/>)
    const list = screen.getByRole('list', { name: 'Representative skills' })
    const names = () => within(list).getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)
    expect(names()).toEqual(['Cluster Health Check', 'Troubleshooting', 'Blue-Green Deployment', 'Canary Deployment', 'Rollback'])
    fireEvent.click(screen.getByRole('button', { name: 'Read-only' }))
    expect(screen.getByRole('button', { name: 'Read-only' })).toHaveAttribute('aria-pressed', 'true')
    expect(names()).toEqual(['Cluster Health Check', 'Troubleshooting'])
    fireEvent.click(screen.getByRole('button', { name: 'Changes state' }))
    expect(names()).toEqual(['Blue-Green Deployment', 'Canary Deployment', 'Rollback'])
    for (const name of ['Blue-Green Deployment', 'Canary Deployment', 'Rollback']) {
      expect(within(within(list).getByRole('article', { name })).getByText('Changes state')).toBeVisible()
    }
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(names()).toHaveLength(PREVIEW_SKILLS.length)
  })

  it('is informational only: no request, no form, no action beyond the filter', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { container } = render(<GitOpsSkillsPreview/>)
    fireEvent.click(screen.getByRole('button', { name: 'Changes state' }))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(container.querySelectorAll('form, input, select, textarea, a[href]')).toHaveLength(0)
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['All', 'Read-only', 'Changes state'])
  })
})
