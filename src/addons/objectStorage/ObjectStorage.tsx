import { useEffect, useRef, useState } from 'react'
import { DataTable, type Column } from '../../ui/DataTable'
import { PageHeader } from '../../ui/PageHeader'
import { StateMessage } from '../../ui/StateMessage'
import type { AddOnPageProps } from '../contract'
import { Tile } from '../shared/Tile'
import { formatBytes, formatCount, formatUptime, reasonText, share, versionLabel, type Bucket, type Overview } from './model'

const API = '/api/console/v0/object-storage'
type Failure = { status: number, message: string }

const percent = (value: number | null) => (value === null ? null : `${value < 1 && value > 0 ? '<1' : Math.round(value)}%`)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Unavailable')

function quotaCell(bucket: Bucket) {
  const { quota } = bucket
  if (quota.status === 'none') return <span className="addon-muted">No quota</span>
  if (quota.status === 'unavailable') return <span className="addon-muted" title={reasonText(quota.reason)}>Unavailable</span>
  const used = percent(share(bucket.sizeBytes, quota.bytes))
  return <>{formatBytes(quota.bytes)}{quota.type ? ` (${quota.type.toLowerCase()})` : ''}{used && <span className="addon-muted"> · {used} used</span>}</>
}

const COLUMNS: Column<Bucket>[] = [
  { id: 'name', header: 'Bucket', rowHeader: true, sortValue: row => row.name, cell: row => <code>{row.name}</code> },
  { id: 'size', header: 'Size', numeric: true, sortValue: row => row.sizeBytes ?? -1, cell: row => formatBytes(row.sizeBytes) },
  { id: 'objects', header: 'Objects', numeric: true, sortValue: row => row.objects ?? -1, cell: row => formatCount(row.objects) },
  { id: 'quota', header: 'Quota', cell: quotaCell },
]

function Tiles({ overview }: { overview: Overview }) {
  const { health, server, capacity, usage } = overview
  const used = capacity.status === 'observed' ? share(capacity.usedBytes, capacity.totalBytes) : null
  const version = versionLabel(server.status === 'observed' ? server.version : null)
  return <div className="addon-tiles">
    <Tile label="Health" value={health.status === 'Unavailable' ? 'Unavailable' : health.status === 'Ready' ? 'Ready' : 'Not ready'}
      tone={health.status === 'Ready' ? 'ready' : health.status === 'NotReady' ? 'failed' : 'unknown'}
      verdict={health.status === 'Unavailable' ? 'Unknown' : health.status === 'Ready' ? 'Serving' : 'Not serving'}>
      {health.status === 'Unavailable' ? reasonText(health.reason) : 'Readiness of the S3 endpoint.'}</Tile>
    {server.status === 'observed'
      ? <Tile label="Version" value={version.figure} title={version.full ?? undefined} tone={server.drives.offline ? 'pending' : 'ready'}
        verdict={server.drives.offline ? `${server.drives.offline} drive${server.drives.offline === 1 ? '' : 's'} offline` : 'All drives online'}>
        {version.detail && <>{version.detail} · </>}{server.servers.online} of {server.servers.total} server{server.servers.total === 1 ? '' : 's'} online · {server.drives.total} drive{server.drives.total === 1 ? '' : 's'} · up {formatUptime(server.uptimeSeconds)}</Tile>
      : <Tile label="Version" value="Unavailable" tone="unknown" verdict="Unknown">{reasonText(server.reason)}</Tile>}
    {capacity.status === 'observed'
      ? <Tile label="Capacity" value={formatBytes(capacity.totalBytes)} tone={used !== null && used >= 85 ? 'pending' : 'ready'}
        verdict={used === null ? 'Usage unknown' : `${percent(used)} used`}>
        {formatBytes(capacity.usedBytes)} used · {formatBytes(capacity.freeBytes)} free (raw drive space)</Tile>
      : <Tile label="Capacity" value="Unavailable" tone="unknown" verdict="Unknown">{reasonText(capacity.reason)}</Tile>}
    {usage.status === 'observed'
      ? <Tile label="Buckets" value={formatCount(usage.bucketCount)} tone={usage.complete ? 'ready' : 'pending'} verdict={usage.complete ? 'Scanned' : 'Scan incomplete'}>
        {formatCount(usage.objects)} objects · {formatBytes(usage.bytes)} stored</Tile>
      : <Tile label="Buckets" value="Unavailable" tone="unknown" verdict="Unknown">{reasonText(usage.reason)}</Tile>}
  </div>
}

function BucketsSection({ overview }: { overview: Overview }) {
  const { buckets, usage } = overview
  return <section className="addon-section" aria-labelledby="object-storage-buckets">
    <h2 id="object-storage-buckets">Buckets</h2>
    <p className="addon-explainer" role="note">Sizes and object counts come from the RustFS usage scanner
      {usage.status === 'observed' && usage.lastUpdate ? <> (last scan {when(usage.lastUpdate)})</> : null}: they lag behind recent writes.
      Quotas are the limits configured in RustFS. Object contents are never read.</p>
    {buckets.status === 'unavailable'
      ? <StateMessage kind="unavailable">Buckets are not shown: {reasonText(buckets.reason)}</StateMessage>
      : <>
        {usage.status === 'observed' && !usage.complete && <p className="data-warning" role="note">The usage scan has not completed: sizes may be incomplete.</p>}
        {buckets.truncated && <p className="data-warning" role="note">Only the first {buckets.items.length} buckets are listed.</p>}
        {buckets.unrecognized > 0 && <p className="data-warning" role="note">{buckets.unrecognized === 1 ? 'One usage entry was' : `${buckets.unrecognized} usage entries were`} not
          recognized as a bucket and {buckets.unrecognized === 1 ? 'is' : 'are'} not shown.</p>}
        <DataTable label="Buckets of the object storage" rows={buckets.items} rowKey={row => row.name} columns={COLUMNS}
          empty={<StateMessage kind="empty">The object storage has no buckets.</StateMessage>}/>
      </>}
  </section>
}

export default function ObjectStorage({ generation, onSessionEnded }: AddOnPageProps) {
  const [overview, setOverview] = useState<Overview | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const loads = useRef(0)

  useEffect(() => {
    const current = ++loads.current
    const controller = new AbortController()
    fetch(API, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json().catch(() => null)
        if (current !== loads.current) return
        if (response.status === 401) { onSessionEnded(); return }
        if (!response.ok) { setFailure({ status: response.status, message: payload?.error?.message ?? 'The object storage overview is unavailable.' }); return }
        setOverview(payload.data as Overview)
        setFailure(null)
      }, (error: unknown) => {
        if (current === loads.current && (error as { name?: string })?.name !== 'AbortError') setFailure({ status: 0, message: 'The Console could not be reached.' })
      })
    return () => controller.abort()
  }, [generation, onSessionEnded])

  return <>
    <PageHeader eyebrow="Add-on · Preview" title="Object Storage"
      description="The platform object storage (RustFS), read-only: health, capacity and buckets. Nothing can be changed here."
      action={overview && <span className="addon-observed">Observed {when(overview.observedAt)}</span>}/>
    {failure ? <StateMessage kind={failure.status === 403 ? 'denied' : 'unavailable'} title={failure.status === 403 ? 'Not available to your account' : 'Object storage unavailable'}>
      {failure.message}</StateMessage>
      : !overview ? <StateMessage kind="loading">Loading the object storage overview…</StateMessage>
        : <>
          <Tiles overview={overview}/>
          <BucketsSection overview={overview}/>
          <p className="addon-muted object-storage-console-note" role="note">The RustFS management console is not exposed through OpenKubes.</p>
        </>}
  </>
}
