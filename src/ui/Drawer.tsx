import { useEffect, useRef, type ReactNode } from 'react'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

// Side panel for the details of one item (Kite-style list → detail). Modal: focus moves to the close
// button, stays inside the panel, Escape or the backdrop closes it, and focus returns to the opener.
export function Drawer({ id, eyebrow, title, closeLabel, onClose, children }: {
  id: string, eyebrow?: string, title: string, closeLabel: string, onClose: () => void, children: ReactNode,
}) {
  const panel = useRef<HTMLElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    close.current?.focus()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])
  return <div className="drawer-layer" role="presentation" onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <aside ref={panel} className="drawer ui-drawer" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); return }
      if (event.key !== 'Tab' || !panel.current) return
      const focusable = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const first = focusable[0], last = focusable[focusable.length - 1]
      if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
        event.preventDefault()
        ;(event.shiftKey ? last : first)?.focus()
      }
    }}>
      <header><div>{eyebrow && <span className="eyebrow">{eyebrow}</span>}<h2 id={`${id}-title`}>{title}</h2></div>
        <button ref={close} type="button" className="icon-button" onClick={onClose} aria-label={closeLabel}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button></header>
      {children}
    </aside>
  </div>
}
