import { fireEvent, render, screen, within } from '@testing-library/react'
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

describe('DataTable', () => {
  type Item = { id: string, name: string, count: number }
  const items: Item[] = [{ id: '1', name: 'beta', count: 10 }, { id: '2', name: 'Alpha', count: 2 }, { id: '3', name: 'gamma', count: 7 }]
  const columns = [
    { id: 'name', header: 'Name', rowHeader: true, sortValue: (row: Item) => row.name, cell: (row: Item) => <button type="button">{row.name}</button> },
    { id: 'count', header: 'Count', sortValue: (row: Item) => row.count, cell: (row: Item) => row.count },
    { id: 'note', header: 'Note', cell: () => 'x' },
  ]
  const names = () => screen.getAllByRole('rowheader').map(cell => cell.textContent)

  it('keeps the given order, then sorts ascending and descending with aria-sort', async () => {
    const { DataTable } = await import('./DataTable')
    render(<DataTable label="Items" rows={items} rowKey={row => row.id} columns={columns}/>)
    expect(screen.getByRole('region', { name: 'Items' })).toBeInTheDocument()
    expect(names()).toEqual(['beta', 'Alpha', 'gamma'])
    expect(screen.getByRole('columnheader', { name: /Note/ })).not.toHaveAttribute('aria-sort')
    fireEvent.click(screen.getByRole('button', { name: /^Name/ }))
    expect(names()).toEqual(['Alpha', 'beta', 'gamma'])
    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute('aria-sort', 'ascending')
    fireEvent.click(screen.getByRole('button', { name: /^Name/ }))
    expect(names()).toEqual(['gamma', 'beta', 'Alpha'])
    fireEvent.click(screen.getByRole('button', { name: /^Count/ }))
    expect(names()).toEqual(['Alpha', 'gamma', 'beta'])
    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute('aria-sort', 'none')
  })

  it('moves focus between rows with Arrow keys, Home and End, and opens rows on click but not on their buttons', async () => {
    const { DataTable } = await import('./DataTable')
    const onRowClick = vi.fn()
    render(<DataTable label="Items" rows={items} rowKey={row => row.id} columns={columns} onRowClick={onRowClick}/>)
    const first = screen.getByRole('button', { name: 'beta' })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Alpha' }), { key: 'End' })
    expect(screen.getByRole('button', { name: 'gamma' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'gamma' }), { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.click(screen.getAllByRole('cell')[0])
    expect(onRowClick).toHaveBeenCalledWith(items[0])
    fireEvent.click(first)
    expect(onRowClick).toHaveBeenCalledTimes(1)
  })

  it('shows the empty state inside the region', async () => {
    const { DataTable } = await import('./DataTable')
    render(<DataTable label="Items" rows={[] as Item[]} rowKey={row => row.id} columns={columns} empty="Nothing here."/>)
    expect(within(screen.getByRole('region', { name: 'Items' })).getByRole('status')).toHaveTextContent('Nothing here.')
  })
})

describe('StateMessage', () => {
  it('announces denial as an alert and every other state politely', async () => {
    const { StateMessage } = await import('./StateMessage')
    const { rerender } = render(<StateMessage kind="denied">Not permitted.</StateMessage>)
    expect(screen.getByRole('alert')).toHaveTextContent('Not permitted.')
    for (const kind of ['loading', 'empty', 'unavailable', 'stale'] as const) {
      rerender(<StateMessage kind={kind}>{kind}</StateMessage>)
      expect(screen.getByRole('status')).toHaveTextContent(kind)
    }
  })
})

describe('ScopeSelect', () => {
  it('offers an all entry, the options and a disabled placeholder for an unknown value', async () => {
    const { ScopeSelect } = await import('./ScopeSelect')
    const onChange = vi.fn()
    const { rerender } = render(<ScopeSelect label="Namespace" value="" onChange={onChange} all={{ value: '', label: 'All namespaces' }}
      options={[{ value: 'shop', label: 'shop' }, { value: 'core', label: 'core' }]}/>)
    const select = screen.getByRole('combobox', { name: 'Namespace' })
    expect(within(select).getAllByRole('option').map(option => option.textContent)).toEqual(['All namespaces', 'shop', 'core'])
    fireEvent.change(select, { target: { value: 'core' } })
    expect(onChange).toHaveBeenCalledWith('core')
    rerender(<ScopeSelect label="Cluster" value="gone" onChange={onChange} placeholder="Select a cluster" options={[{ value: 'a', label: 'Alpha' }]}/>)
    const cluster = screen.getByRole('combobox', { name: 'Cluster' })
    expect(cluster).toHaveValue('')
    expect(within(cluster).getByRole('option', { name: 'Select a cluster' })).toBeDisabled()
  })
})

describe('DataTable column roles', () => {
  it('marks numeric and secondary columns on header and cells and truncates with a title', async () => {
    const { DataTable } = await import('./DataTable')
    type Row = { id: string, name: string, count: number }
    render(<DataTable label="Rows" rows={[{ id: '1', name: 'a-very-long-resource-name', count: 12 }] as Row[]} rowKey={row => row.id} columns={[
      { id: 'name', header: 'Name', rowHeader: true, title: row => row.name, cell: row => row.name },
      { id: 'count', header: 'Count', numeric: true, cell: row => row.count },
      { id: 'note', header: 'Note', secondary: true, cell: () => 'detail' },
    ]}/>)
    expect(screen.getByRole('columnheader', { name: 'Count' })).toHaveClass('ui-num')
    expect(screen.getByRole('cell', { name: '12' })).toHaveClass('ui-num')
    expect(screen.getByRole('columnheader', { name: 'Note' })).toHaveClass('ui-secondary')
    expect(screen.getByRole('cell', { name: 'detail' })).toHaveClass('ui-secondary')
    expect(screen.getByTitle('a-very-long-resource-name')).toHaveClass('ui-truncate')
  })
})

describe('StateMessage with a title', () => {
  it('renders a page-level state with its own heading', async () => {
    const { StateMessage } = await import('./StateMessage')
    render(<StateMessage kind="empty" title="No clusters yet">Clusters appear once registered.</StateMessage>)
    expect(within(screen.getByRole('status')).getByRole('heading', { name: 'No clusters yet' })).toBeInTheDocument()
  })
})

describe('PageHeader', () => {
  it('renders eyebrow, title, description and actions', async () => {
    const { PageHeader } = await import('./PageHeader')
    render(<PageHeader eyebrow="Fleet" title="Clusters" description="All clusters." action={<button type="button">Register</button>}/>)
    expect(screen.getByRole('heading', { level: 1, name: 'Clusters' })).toBeInTheDocument()
    expect(screen.getByText('Fleet')).toHaveClass('eyebrow')
    expect(screen.getByRole('button', { name: 'Register' }).closest('.page-title-actions')).not.toBeNull()
  })
})
