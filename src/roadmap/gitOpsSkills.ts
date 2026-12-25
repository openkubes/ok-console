// GitOps and Skills roadmap preview content (OK-270 Track A). Static text: no data source, no API.
export const GITOPS_SKILLS_TARGET_RELEASE = 'v1.3 (tentative)'

export type Effect = 'read-only' | 'changes-state'
export type Filter = 'all' | Effect

export const EFFECT_LABEL: Record<Effect, string> = { 'read-only': 'Read-only', 'changes-state': 'Changes state' }

export const STEPS = [
  ['AI thinks', 'OK AI reads your question and the observed state, then suggests a skill. It proposes; it never acts.'],
  ['Skills define', 'A versioned skill states its inputs, the access it needs, its steps and how success is checked.'],
  ['Git declares', 'A change is a reviewable commit or pull request, approved by a person, never a hidden write.'],
  ['OpenKubes executes', 'Your GitOps reconciler or the OpenKubes control plane applies it, within your existing access.'],
  ['Evidence proves', 'The result is checked against the observed cluster state and recorded in Evidence & Audit.'],
] as const

export const PREVIEW_SKILLS: ReadonlyArray<{ name: string, effect: Effect, text: string, verifiedBy: string }> = [
  { name: 'Cluster Health Check', effect: 'read-only', text: 'Checks nodes, workloads, capacity and recent warnings across a cluster and summarizes what needs attention.', verifiedBy: 'a checklist of observed conditions, each with its source.' },
  { name: 'Troubleshooting', effect: 'read-only', text: 'Follows a failing workload through its Pods, Events and related resources and explains the likely cause.', verifiedBy: 'the Events and resources that support each finding.' },
  { name: 'Blue-Green Deployment', effect: 'changes-state', text: 'Prepares a new version beside the current one and proposes the traffic switch as a reviewable change.', verifiedBy: 'readiness of the new version before and after the switch.' },
  { name: 'Canary Deployment', effect: 'changes-state', text: 'Shifts traffic to a new version in small steps, pausing at each step against agreed success criteria.', verifiedBy: 'the success criteria at every step, with automatic pause.' },
  { name: 'Rollback', effect: 'changes-state', text: 'Returns a workload to its last known-good version by reverting the change in Git.', verifiedBy: 'the observed version and health after the revert.' },
]

