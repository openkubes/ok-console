import type { ReactNode } from 'react'

// WAI-ARIA tabs with roving focus: Arrow keys, Home and End move between tabs.
export function Tabs<T extends string>({ id, label, tabs, value, onChange, children }: {
  id: string, label: string, tabs: readonly T[], value: T, onChange: (tab: T) => void, children: ReactNode,
}) {
  const key = (tab: T) => `${id}-tab-${tab.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  return <>
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={event => {
      const index = tabs.indexOf(value), last = tabs.length - 1
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
        : event.key === 'ArrowRight' ? (index + 1) % tabs.length
          : event.key === 'ArrowLeft' ? (index + last) % tabs.length : undefined
      if (next === undefined) return
      event.preventDefault()
      onChange(tabs[next])
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
    }}>
      {tabs.map(tab => <button key={tab} type="button" id={key(tab)} role="tab" aria-controls={`${id}-panel`} aria-selected={tab === value}
        tabIndex={tab === value ? 0 : -1} className={tab === value ? 'active' : ''} onClick={() => onChange(tab)}>{tab}</button>)}
    </div>
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={key(value)} className="ui-tab-panel">{children}</div>
  </>
}
