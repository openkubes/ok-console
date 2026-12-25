export type ScopeOption = { value: string, label: string }

// The one cluster / namespace selector of Console views (Workloads, Resource Explorer, Virtual Machines, inventories).
// It only narrows a view over data the server already released; it never widens what a session may read.
export function ScopeSelect({ label, value, onChange, options, all, placeholder, ariaLabel }: {
  label: string, value: string, onChange: (value: string) => void, options: readonly ScopeOption[],
  /** An entry that selects everything, for example { value: '', label: 'All namespaces' }. */
  all?: ScopeOption,
  /** A disabled entry shown while the current value matches no option. */
  placeholder?: string,
  ariaLabel?: string,
}) {
  const known = (all && all.value === value) || options.some(option => option.value === value)
  return <label className="workload-filter"><span>{label}</span>
    <select aria-label={ariaLabel} value={known || !placeholder ? value : ''} onChange={event => onChange(event.target.value)}>
      {placeholder && !known && <option value="" disabled>{placeholder}</option>}
      {all && <option value={all.value}>{all.label}</option>}
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>
}
