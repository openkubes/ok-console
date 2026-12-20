// Illustrative preview content (the demo capability catalog shown when no capability is observed, and the
// Developer Workspaces preview) is part of the shared Console. A build can switch it off with
// VITE_CONSOLE_PREVIEW_CONTENT=false; the local okdev Console does, so it shows observed infrastructure only.
export const previewContentEnabled = (): boolean => import.meta.env.VITE_CONSOLE_PREVIEW_CONTENT !== 'false'
