import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Drawer } from './Drawer'
import { Tabs } from './Tabs'

function DrawerHost({ onClose = vi.fn() }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" onClick={() => setOpen(true)}>Open details</button>
    {open && <Drawer id="t" title="Item one" closeLabel="Close item one" onClose={() => { onClose(); setOpen(false) }}>
      <button type="button">First action</button><button type="button">Last action</button>
    </Drawer>}
  </>
}

describe('Drawer', () => {
  it('is a labelled modal dialog that takes focus, traps Tab and returns focus on Escape', () => {
    const onClose = vi.fn()
    render(<DrawerHost onClose={onClose}/>)
    const opener = screen.getByRole('button', { name: 'Open details' })
    opener.focus(); fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Item one' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    const close = screen.getByRole('button', { name: 'Close item one' })
    expect(close).toHaveFocus()
    screen.getByRole('button', { name: 'Last action' }).focus()
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(close).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: 'Last action' })).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener).toHaveFocus()
  })
})

describe('Tabs', () => {
  it('selects with click and arrow keys and labels the panel by the selected tab', () => {
    function Host() {
      const [tab, setTab] = useState<'One' | 'Two' | 'Three'>('One')
      return <Tabs id="x" label="Example" tabs={['One', 'Two', 'Three'] as const} value={tab} onChange={setTab}><p>Panel {tab}</p></Tabs>
    }
    render(<Host/>)
    const list = screen.getByRole('tablist', { name: 'Example' })
    expect(screen.getByRole('tabpanel', { name: 'One' })).toHaveTextContent('Panel One')
    fireEvent.keyDown(list, { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: 'Three' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Three' })).toHaveFocus()
    fireEvent.keyDown(list, { key: 'Home' })
    expect(screen.getByRole('tabpanel', { name: 'One' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }))
    expect(screen.getByRole('tabpanel', { name: 'Two' })).toHaveTextContent('Panel Two')
    expect(screen.getByRole('tab', { name: 'One' })).toHaveAttribute('tabindex', '-1')
  })
})
