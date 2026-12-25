import { createContext, useContext, type ReactNode } from 'react'

// Add-ons enabled for this installation, as the BFF published them (bff/addOns.mjs, from Helm/GitOps). null: not
// published (static hosting without the BFF, or an older BFF), so every installed add-on is shown.
const AddOnEnablementContext = createContext<readonly string[] | null>(null)

export function AddOnEnablementProvider({ enabled, children }: { enabled: readonly string[] | null; children: ReactNode }) {
  return <AddOnEnablementContext.Provider value={enabled}>{children}</AddOnEnablementContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export const useEnabledAddOnIds = () => useContext(AddOnEnablementContext)
