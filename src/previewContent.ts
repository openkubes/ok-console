import { consoleDataMode } from './data/consoleData'

// Illustrative preview content (the demo capability catalog and the Developer Workspaces preview) is off
// by default. Only an explicit demo build turns it on with VITE_CONSOLE_PREVIEW_CONTENT=true.
export const previewContentEnabled = (): boolean => import.meta.env.VITE_CONSOLE_PREVIEW_CONTENT === 'true'

// Prototype surfaces without a backend integration (simulated shell, agent catalog, change proposals,
// global search and notifications) appear only with fixture data or in an explicit demo build.
export const prototypesVisible = (): boolean => consoleDataMode === 'fixture' || previewContentEnabled()
