// Signal kinds returned by the ADR-021 workload evaluation. Labels only; no raw payloads.
export const SIGNALS = [
  { type: 'deployment-status', label: 'Deployment status' },
  { type: 'pod-status', label: 'Pod status' },
  { type: 'event-observation', label: 'Events' },
  { type: 'service-endpoints', label: 'Service endpoints' },
  { type: 'coverage', label: 'Observation coverage' },
] as const

export const signalLabel = (type: string) => SIGNALS.find((item) => item.type === type)?.label ?? type.replaceAll('-', ' ')
