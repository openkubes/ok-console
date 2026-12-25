import type { ReactNode, Ref } from 'react'

// The one page header of Console views: eyebrow (section), title (h1), a short description and optional actions.
export function PageHeader({ eyebrow, title, description, action, headingRef }: {
  eyebrow: string, title: string, description?: ReactNode, action?: ReactNode, headingRef?: Ref<HTMLHeadingElement>,
}) {
  return <header className="page-title">
    <div className="page-title-copy"><div className="eyebrow">{eyebrow}</div>
      <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</h1>
      {description && <p>{description}</p>}</div>
    {action && <div className="page-title-actions">{action}</div>}
  </header>
}
