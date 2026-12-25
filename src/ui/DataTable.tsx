import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import './ui.css'

export type Column<T> = {
  id: string
  header: string
  cell: (row: T) => ReactNode
  /** Makes the column sortable; strings compare case-insensitively, numbers numerically. */
  sortValue?: (row: T) => string | number
  /** The cell that names the row (th scope="row"). */
  rowHeader?: boolean
  /** Visually hidden header, for example an actions column. */
  hiddenHeader?: boolean
  /** aria-sort for a view sorted by its own control (no header button). */
  ariaSort?: 'ascending' | 'descending' | 'other'
  /** Class for this column's body cells. */
  cellClassName?: string
  /** Numbers and counts: right-aligned with tabular figures, header included. */
  numeric?: boolean
  /** Less important detail: hidden on narrow screens so the table fits without horizontal scrolling. */
  secondary?: boolean
  /** Truncates long values to one line; the full value stays available on hover and to assistive technology. */
  title?: (row: T) => string
}
type Sort = { id: string, direction: 'ascending' | 'descending' }

const compare = (a: string | number, b: string | number) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { sensitivity: 'base', numeric: true })

// Moves focus to the same kind of control in the neighbouring row: Arrow keys, Home and End (Kite-style keyboard lists).
const FOCUSABLE = 'button, a[href], [tabindex]:not([tabindex="-1"])'
const moveFocus = (event: KeyboardEvent<HTMLTableSectionElement>) => {
  const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
  if (!keys.includes(event.key)) return
  const row = (event.target as HTMLElement).closest('tr')
  if (!row) return
  const rows = [...event.currentTarget.querySelectorAll('tr')]
  const index = rows.indexOf(row)
  const next = event.key === 'Home' ? rows[0] : event.key === 'End' ? rows[rows.length - 1]
    : rows[index + (event.key === 'ArrowDown' ? 1 : -1)]
  const target = next?.querySelector<HTMLElement>(FOCUSABLE)
  if (!target) return
  event.preventDefault()
  target.focus()
}

// One table for Console lists (Users, Resource Explorer, …): a labelled scroll region, optional sortable columns with
// aria-sort, keyboard row navigation and an empty state. Rows keep their given order until a column is sorted.
export function DataTable<T>({ label, columns, rows, rowKey, empty, onRowClick, rowClassName, className = '' }: {
  label: string, columns: Column<T>[], rows: T[], rowKey: (row: T) => string, empty?: ReactNode,
  onRowClick?: (row: T) => void, rowClassName?: (row: T) => string, className?: string,
}) {
  const [sort, setSort] = useState<Sort>()
  const column = columns.find(item => item.id === sort?.id && item.sortValue)
  const shown = column?.sortValue ? [...rows].sort((a, b) => {
    const order = compare(column.sortValue!(a), column.sortValue!(b))
    return sort!.direction === 'ascending' ? order : -order
  }) : rows
  const toggle = (id: string) => setSort(current => current?.id === id
    ? { id, direction: current.direction === 'ascending' ? 'descending' : 'ascending' } : { id, direction: 'ascending' })
  const rowClick = (row: T) => onRowClick && ((event: MouseEvent<HTMLTableRowElement>) => {
    if (!(event.target as HTMLElement).closest('button, a, input, select')) onRowClick(row)
  })
  const classes = (item: Column<T>, extra?: string) => [item.numeric ? 'ui-num' : '', item.secondary ? 'ui-secondary' : '', extra ?? ''].join(' ').trim() || undefined
  const content = (item: Column<T>, row: T) => item.title ? <span className="ui-truncate" title={item.title(row)}>{item.cell(row)}</span> : item.cell(row)
  return <div className={`ui-table ${className}`.trim()} role="region" aria-label={label} tabIndex={0}>
    <table aria-label={label}>
      <thead><tr>{columns.map(item => {
        const direction = sort?.id === item.id ? sort.direction : undefined
        return <th key={item.id} scope="col" className={classes(item)} aria-sort={item.sortValue ? direction ?? 'none' : item.ariaSort}>
          {item.hiddenHeader ? <span className="sr-only">{item.header}</span>
            : item.sortValue ? <button type="button" className="ui-table-sort" onClick={() => toggle(item.id)}>
              {item.header}<span aria-hidden="true" className="ui-table-sort-mark">{direction === 'ascending' ? '▲' : direction === 'descending' ? '▼' : '↕'}</span>
            </button> : item.header}
        </th>
      })}</tr></thead>
      <tbody onKeyDown={moveFocus}>{shown.map(row => <tr key={rowKey(row)} role="row" className={[onRowClick ? 'ui-table-clickable' : '', rowClassName?.(row) ?? ''].join(' ').trim() || undefined} onClick={rowClick(row)}>
        {columns.map(item => item.rowHeader ? <th key={item.id} scope="row" className={classes(item, item.cellClassName)}>{content(item, row)}</th>
          : <td key={item.id} className={classes(item, item.cellClassName)}>{content(item, row)}</td>)}
      </tr>)}</tbody>
    </table>
    {!rows.length && empty && <div className="ui-table-empty" role="status">{empty}</div>}
  </div>
}
