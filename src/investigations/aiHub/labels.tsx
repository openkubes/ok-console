import type { ReactNode } from 'react'

// Every AI Hub surface states where its content comes from.
export type SourceKind = 'backend' | 'recorded' | 'mock' | 'future'

const SOURCE_TEXT: Record<SourceKind, string> = {
  backend: 'Console backend',
  recorded: 'Recorded evidence',
  mock: 'Illustrative mock',
  future: 'Future capability',
}

const SOURCE_MEANING: Record<SourceKind, string> = {
  backend: 'Read from the Console BFF in this session',
  recorded: 'Archived qualification or synthetic capture',
  mock: 'Example content for design review',
  future: 'Designed, not yet available',
}

export function SourceLabel({ kind, children }: { kind: SourceKind; children?: ReactNode }) {
  return <span className="okai-source" data-source={kind}>{children ?? SOURCE_TEXT[kind]}</span>
}

export function SourceLegend() {
  return <dl className="okai-legend" aria-label="Content labels">
    {(Object.keys(SOURCE_TEXT) as SourceKind[]).map((kind) => <div key={kind}>
      <dt><SourceLabel kind={kind}/></dt><dd>{SOURCE_MEANING[kind]}</dd>
    </div>)}
  </dl>
}

export function Breadcrumbs({ items }: { items: { label: string; href?: string }[] }) {
  return <nav className="okai-breadcrumbs" aria-label="Breadcrumb"><ol>
    {items.map(({ label, href }, index) => <li key={label}>
      {href && index < items.length - 1 ? <a href={href}>{label}</a> : <span aria-current={index === items.length - 1 ? 'page' : undefined}>{label}</span>}
    </li>)}
  </ol></nav>
}
