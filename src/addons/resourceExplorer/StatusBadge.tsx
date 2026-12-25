import type { Status } from './model'

export const StatusBadge = ({ status }: { status: Status }) => <span className={`status status-${status.tone}`}>{status.label}</span>
