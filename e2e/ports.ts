// E2E servers bind loopback ports that default to 8787 (prototype BFF), 8789 (pinned-clock current fixture) and 8793
// (Vite layout harness), as in CI. Set OK_E2E_PORT / OK_E2E_CURRENT_PORT / OK_E2E_LAYOUT_PORT to run the suite beside a
// developer Console that holds those ports.
export const E2E_PORT = Number(process.env.OK_E2E_PORT ?? 8787)
export const E2E_CURRENT_PORT = Number(process.env.OK_E2E_CURRENT_PORT ?? 8789)
export const E2E_ORIGIN = `http://127.0.0.1:${E2E_PORT}`
export const E2E_CURRENT_ORIGIN = `http://127.0.0.1:${E2E_CURRENT_PORT}`
export const E2E_LAYOUT_PORT = Number(process.env.OK_E2E_LAYOUT_PORT ?? 8793)
export const E2E_LAYOUT_ORIGIN = `http://127.0.0.1:${E2E_LAYOUT_PORT}`
