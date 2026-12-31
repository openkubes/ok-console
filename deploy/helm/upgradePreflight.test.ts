// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The script runs itself unless imported for a test.
;(globalThis as Record<string, unknown>).__okConsolePreflightImport = true
const { assess, entriesOf, preflight, report } = await import('./openkubes-console/files/upgrade/preflight-1.4.0.mjs')

const D = 'oidc-user-11111111-1111-4111-8111-111111111111'
const since = new Date('2026-12-01T10:00:00Z')
const row = (identity_id: string, cluster_id = 'cluster-a') => ({ environment_id: 'dev', tenant_id: 'team', cluster_id, identity_id, records: 1, since })
const subjects = JSON.stringify({ version: 'v1', subjects: [
  { providerSubject: 'sub-alice', identityId: 'alice', displayName: 'Alice' },
  { providerSubject: 'sub-bob', identityId: 'team', displayName: 'Bob' },
  { providerSubject: 'sub-carol', identityId: 'team', displayName: 'Carol' },
] })

describe('Console 1.4.0 upgrade preflight (database part)', () => {
  it('lists pre-1.4.0 access of subjects.json entries for review, shared and orphaned entries, and skips directory users', () => {
    const findings = assess([row('alice'), row('team'), row('gone'), row(D)], entriesOf(subjects))
    expect(findings.map((item: { finding: string }) => item.finding)).toEqual(['review', 'shared', 'orphaned', 'directory'])
    const { lines, code } = report({ schema: '1.3.0', findings })
    expect(code).toBe(3)
    expect(lines.join('\n')).toContain('REVIEW alice on cluster-a (environment dev, tenant team; 1 record since 2026-12-01T10:00:00.000Z): subjects.json names sub-alice (Alice)')
    expect(lines.join('\n')).toContain('sub-bob (Bob), sub-carol (Carol)')
    expect(lines.join('\n')).toContain(`OK     ${D} on cluster-a`)
    expect(lines.at(-1)).toContain('3 access record groups to review')
  })

  it('reviews a subjects.json entry named like a directory identity, and records already being removed', () => {
    const named = JSON.stringify({ version: 'v1', subjects: [{ providerSubject: 'sub-z', identityId: D }] })
    const findings = assess([row(D), { ...row('alice', 'cluster-b'), revoking: true }], entriesOf(named))
    expect(findings.map((item: { finding: string }) => item.finding)).toEqual(['review', 'removing'])
    expect(report({ schema: '1.4.0', findings }).lines.join('\n')).toContain('Removal already requested: let it complete')
  })

  it('passes with nothing to review', () => {
    expect(report({ schema: '1.4.0', findings: assess([row(D)], entriesOf(undefined)) }).code).toBe(0)
    expect(report({ schema: '1.4.0', findings: [] })).toEqual({ code: 0, lines: ['Database schema: 1.4.0.', 'PASS  No single sign-on Native Access granted before 1.4.0.'] })
  })

  const fakePg = (hasSubjects: boolean, rows: unknown[], seen: string[]) => ({
    Client: class {
      options: unknown
      constructor(options: unknown) { this.options = options; seen.push(JSON.stringify(options)) }
      async connect() {}
      async end() {}
      async query(sql: string) {
        seen.push(sql)
        if (sql.includes('information_schema')) return { rows: [{ subjects: hasSubjects }] }
        if (sql.includes('access_assignments')) return { rows }
        return { rows: [] }
      }
    },
  })
  const files: Record<string, string> = { '/subjects': subjects }
  const env = { OK_CONSOLE_POSTGRES_URL_FILE: '/url', OK_CONSOLE_POSTGRES_CA_FILE: '/ca', OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/subjects' }
  // The installed Console's postgresConnection decides the connection; here a stand-in.
  const connection = async () => ({ connectionString: 'postgresql://console@db:5432/okc', ssl: { ca: 'CA', rejectUnauthorized: true } })

  it('connects as the installed Console does, read-only with timeouts, and reads only unbound records of a 1.4.0 database', async () => {
    const old: string[] = []
    const result = await preflight({ env, connection, read: async (path: string) => files[path], pg: fakePg(false, [row('alice')], old) })
    expect(result.code).toBe(3)
    expect(result.lines[0]).toBe('Database schema: 1.3.0 or earlier.')
    expect(JSON.parse(old[0])).toMatchObject({ connectionString: 'postgresql://console@db:5432/okc', ssl: { ca: 'CA', rejectUnauthorized: true },
      connectionTimeoutMillis: 10_000, statement_timeout: 15_000 })
    expect(old[1]).toBe('SET default_transaction_read_only = on')
    expect(old.at(-1)).not.toContain('subject_id IS NULL')
    const current: string[] = []
    await preflight({ env, connection, read: async (path: string) => files[path], pg: fakePg(true, [], current) })
    expect(current.at(-1)).toContain("method = 'OIDC' AND state <> 'Revoked' AND subject_id IS NULL")
  })

  it('refuses outside the Console container, and uses the runtime\'s rules (no ssl parameters in the URL)', async () => {
    await expect(preflight({ env: {}, pg: fakePg(false, [], []) })).rejects.toThrow('OK_CONSOLE_POSTGRES_URL_FILE is not set')
    const repo = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
    const sslInUrl = { '/url': 'postgresql://console@db:5432/okc?sslmode=disable', '/ca': 'CA' } as Record<string, string>
    const { postgresConnection } = await import('../../bff/security/runtime.mjs')
    await expect(postgresConnection({ OK_CONSOLE_POSTGRES_URL_FILE: '/url', OK_CONSOLE_POSTGRES_CA_FILE: '/ca' }, async (path: string) => sslInUrl[path]))
      .rejects.toThrow('PostgreSQL TLS is configured only through the trusted runtime profile.')
    // The default connection loads exactly that function from the installed Console.
    await expect(preflight({ env: { ...env, OK_PREFLIGHT_APP: repo, OK_CONSOLE_POSTGRES_URL_FILE: '/nonexistent/url' }, pg: fakePg(false, [], []) }))
      .rejects.toThrow('OK_CONSOLE_POSTGRES_URL_FILE could not be read.')
  })

  it('ships with the chart, and the Deployment refuses an upgrade from before 1.4.0 without it', () => {
    const chart = new URL('./openkubes-console/', import.meta.url)
    const template = readFileSync(new URL('templates/deployment.yaml', chart), 'utf8')
    expect(template).toContain('lookup "apps/v1" "Deployment" .Release.Namespace (include "okc.console" .)')
    expect(template).toContain('semverCompare "<1.4.0-0" $from')
    expect(template).toContain('needs the upgrade preflight: run files/upgrade/preflight-1.4.0.sh')
    expect(readFileSync(new URL('values.yaml', chart), 'utf8')).toContain('upgrade:\n  preflight: ""')
    const wrapper = readFileSync(new URL('files/upgrade/preflight-1.4.0.sh', chart), 'utf8')
    expect(wrapper).toContain('/nodejs/bin/node --input-type=module - < "$here/preflight-1.4.0.mjs"')
  })
})
