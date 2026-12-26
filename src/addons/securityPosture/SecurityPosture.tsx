import { useEffect, useState, type ReactNode } from 'react'
import type { KindStatus } from '../../../bff/resourceInventory.mjs'
import { DataTable, type Column } from '../../ui/DataTable'
import { explorerHref } from '../shared/explorerHref'
import { PageHeader } from '../../ui/PageHeader'
import { StateMessage } from '../../ui/StateMessage'
import type { AddOnPageProps } from '../contract'
import { HIDDEN, type Link, type ObservedResourceInventory } from '../resourceExplorer/model'
import { figure, NOT_RELEASED } from '../shared/figures'
import { readQuery, writeQuery } from '../shared/query'
import { ScopeBar } from '../shared/ScopeBar'
import { Tile } from '../shared/Tile'
import { useInventoryScope } from '../shared/useInventoryScope'
import { bestEffort, exposure, images, ingresses, kubeletVersions, podSecurity, policyCoverage, type Exposure, type ImageRow, type IngressRow, type PodSecurityRow,
  type PolicyRow, type PsaLevel } from './model'
import './securityPosture.css'

type Address = { cluster?: string, namespace: string }
const readAddress = (): Address => { const query = readQuery(); return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '' } }

// Present indicators ask for a review (amber); absent ones are neutral, never green: no indicator is not a safety verdict.
const verdict = (count: number | null) => count === null ? { tone: 'unknown' as const, verdict: 'No figure' }
  : count ? { tone: 'pending' as const, verdict: 'Review' } : { tone: 'unknown' as const, verdict: 'None observed' }

function KindNotReleased({ status, label }: { status: KindStatus, label: string }) {
  return <StateMessage kind={status === 'withheld' ? 'denied' : 'unavailable'}>{status === 'withheld'
    ? `Hidden — you don't have access to ${label}.` : `${label} are not reported by this cluster.`} No indicator is shown; this does not mean that none applies.</StateMessage>
}
function Section({ id, title, children }: { id: string, title: string, children: ReactNode }) {
  return <section className="addon-section" aria-labelledby={`posture-${id}`}><h2 id={`posture-${id}`}>{title}</h2>{children}</section>
}
const LevelText = ({ value }: { value: PsaLevel | null }) => value ? <span className={`posture-level posture-level-${value}`}>{value}</span> : <span className="addon-muted">Not labelled</span>

function Posture({ inventory, clusterId, clusterName, namespace }: { inventory: ObservedResourceInventory, clusterId: string, clusterName: string, namespace: string }) {
  const psa = podSecurity(inventory, namespace)
  const exposed = exposure(inventory, namespace)
  const refs = images(inventory, namespace)
  const qos = bestEffort(inventory, namespace)
  const kubelets = kubeletVersions(inventory)
  const routes = ingresses(inventory, namespace)
  const coverage = policyCoverage(inventory, namespace)
  const link = (item: Link, text = item.namespace ? `${item.namespace}/${item.name}` : item.name) => <a className="text-button" href={explorerHref(clusterId, item)}>{text}</a>
  const notEnforcing = psa.total === null || psa.enforcing === null ? null : psa.total - psa.enforcing
  const psaColumns: Column<PodSecurityRow>[] = [
    { id: 'namespace', header: 'Namespace', rowHeader: true, sortValue: row => row.link.name, cell: row => link(row.link, row.link.name) },
    { id: 'enforce', header: 'Enforce', sortValue: row => row.enforce ?? '', cell: row => row.enforce || !row.labelsBounded ? <LevelText value={row.enforce}/>
      : <span className="addon-muted" title="The namespace carries the maximum number of labels the inventory keeps">Unknown (labels bounded)</span> },
    { id: 'audit', header: 'Audit', sortValue: row => row.audit ?? '', cell: row => <LevelText value={row.audit}/> },
    { id: 'warn', header: 'Warn', sortValue: row => row.warn ?? '', cell: row => <LevelText value={row.warn}/> },
  ]
  const exposureColumns: Column<Exposure>[] = [
    { id: 'service', header: 'Service', rowHeader: true, sortValue: row => `${row.link.namespace}/${row.link.name}`, cell: row => link(row.link) },
    { id: 'type', header: 'Type', sortValue: row => row.type, cell: row => row.type },
    { id: 'ports', header: 'Ports', cell: row => row.ports },
    { id: 'external', header: 'External addresses', sortValue: row => row.external.length, cell: row => row.external.join(', ') || (row.type === 'NodePort' ? 'Every node address' : 'None assigned') },
  ]
  const ingressColumns: Column<IngressRow>[] = [
    { id: 'ingress', header: 'Ingress', rowHeader: true, sortValue: row => `${row.link.namespace}/${row.link.name}`, cell: row => link(row.link) },
    { id: 'tls', header: 'TLS', sortValue: row => Number(row.tls), cell: row => row.tls ? 'Configured' : <span className="status status-pending">No TLS</span> },
    { id: 'hosts', header: 'Hosts', cell: row => row.hosts.join(', ') || 'Any host' },
    { id: 'services', header: 'Backends', cell: row => row.services.map(name => name ?? HIDDEN).join(', ') || 'None listed' },
    { id: 'external', header: 'External addresses', cell: row => row.external.join(', ') || 'None assigned' },
  ]
  const policyColumns: Column<PolicyRow>[] = [
    { id: 'namespace', header: 'Namespace', rowHeader: true, sortValue: row => row.link.name, cell: row => link(row.link, row.link.name) },
    { id: 'policies', header: 'NetworkPolicies', cellClassName: 'numeric', sortValue: row => row.policies ?? -1,
      cell: row => row.policies === null
        ? <span className="status status-unknown" title={coverage.truncated ? 'The NetworkPolicy list reached its bound' : 'NetworkPolicies in this namespace are not visible to you'}>Unknown</span>
        : row.policies ? `${row.policies}${row.atLeast ? '+' : ''}` : <span className="status status-pending">None</span> },
    { id: 'types', header: 'Policy types', sortValue: row => row.types.join(','), cell: row => row.types.join(', ') || '—' },
  ]
  const imageColumns: Column<ImageRow>[] = [
    { id: 'image', header: 'Image', rowHeader: true, sortValue: row => row.image, cell: row => <code className="posture-image">{row.image}</code> },
    { id: 'pinning', header: 'Reference', sortValue: row => row.pinning, cell: row => <span className={`posture-pin posture-pin-${row.pinning === 'Digest' ? 'digest' : row.pinning === 'Tag' ? 'tag' : 'moving'}`}>{row.pinning}</span> },
    { id: 'pods', header: 'Pods', cellClassName: 'numeric', sortValue: row => row.pods.length, cell: row => row.pods.length },
    { id: 'namespaces', header: 'Namespaces', sortValue: row => row.namespaces.join(','), cell: row => row.namespaces.join(', ') },
  ]
  return <>
    <section className="addon-tiles posture-tiles" aria-label="Indicator summary">
      <Tile label="Namespaces without enforced Pod Security" value={notEnforcing === null ? '—' : `${notEnforcing}/${figure(psa.total, psa.truncated)}`} {...verdict(notEnforcing)}>
        {psa.total === null ? NOT_RELEASED[psa.status] : 'No baseline or restricted enforce label'}
      </Tile>
      <Tile label="Externally reachable Services" value={figure(exposed.total, exposed.truncated)} {...verdict(exposed.total)}>
        {exposed.total === null ? NOT_RELEASED[exposed.status] : 'LoadBalancer or NodePort'}
      </Tile>
      <Tile label="Ingresses without TLS" value={figure(routes.withoutTls, routes.truncated)} {...verdict(routes.withoutTls)}>
        {routes.withoutTls === null ? NOT_RELEASED[routes.status] : 'No tls section declared'}
      </Tile>
      <Tile label="Namespaces without a NetworkPolicy" value={coverage.uncovered === null || coverage.unknown === coverage.rows.length ? '—'
        : `${coverage.uncovered}/${figure(coverage.rows.length, coverage.namespacesTruncated)}`}
        {...(coverage.uncovered === null || coverage.unknown === coverage.rows.length ? verdict(null)
          : !coverage.uncovered && coverage.unknown ? { tone: 'unknown' as const, verdict: 'Partly unknown' } : verdict(coverage.uncovered))}>
        {coverage.uncovered === null ? NOT_RELEASED[coverage.status] : coverage.unknown ? `${coverage.unknown} unknown: policies not visible to you`
          : 'Declared policies; enforcement depends on the network plugin'}
      </Tile>
      <Tile label="Images not pinned by digest" value={figure(refs.unpinned, refs.truncated)} {...verdict(refs.unpinned)}>
        {refs.unpinned === null ? NOT_RELEASED[refs.status] : `${refs.moving} use latest or no tag`}
      </Tile>
      <Tile label="Pods without resource requests" value={figure(qos.total, qos.truncated)} {...verdict(qos.total)}>
        {qos.total === null ? NOT_RELEASED[qos.status] : qos.unknown ? `BestEffort QoS · ${qos.unknown} not reported` : 'BestEffort QoS class'}
      </Tile>
    </section>

    <Section id="psa" title="Pod Security Admission labels">
      <p className="workload-scope-note">Namespace labels that set the Pod Security Standard Kubernetes applies (enforce) or reports (audit, warn). Without a label,
        a cluster-wide admission default may still apply; the Console cannot see it.</p>
      {psa.status !== 'observed' ? <KindNotReleased status={psa.status} label="Namespaces"/>
        : !psa.rows.length ? <StateMessage kind="empty">No Namespaces were observed{namespace ? ` matching ${namespace}` : ''}.</StateMessage>
          : <DataTable label={`Pod Security labels on ${clusterName}`} rows={psa.rows} rowKey={row => row.link.uid} columns={psaColumns}/>}
    </Section>

    <Section id="exposure" title="Externally reachable Services">
      <p className="workload-scope-note">Services of type LoadBalancer or NodePort accept traffic from outside the cluster network. That is often intended; review that each one is.</p>
      {exposed.status !== 'observed' ? <KindNotReleased status={exposed.status} label="Services"/>
        : !exposed.rows.length ? <StateMessage kind="empty">No LoadBalancer or NodePort Services were observed.</StateMessage>
          : <DataTable label={`Externally reachable Services on ${clusterName}`} rows={exposed.rows} rowKey={row => row.link.uid} columns={exposureColumns}/>}
    </Section>

    <Section id="ingresses" title="Ingresses">
      <p className="workload-scope-note">Ingresses route outside HTTP traffic to Services. Without a <code>tls</code> section the Ingress declares no certificate;
        an ingress controller default may still terminate TLS. Certificate Secrets are never shown.</p>
      {routes.status !== 'observed' ? <KindNotReleased status={routes.status} label="Ingresses"/>
        : !routes.rows.length ? <StateMessage kind="empty">No Ingresses were observed.</StateMessage>
          : <DataTable label={`Ingresses on ${clusterName}`} rows={routes.rows} rowKey={row => row.link.uid} columns={ingressColumns}/>}
    </Section>

    <Section id="networkpolicies" title="NetworkPolicy coverage">
      <p className="workload-scope-note">A namespace without a NetworkPolicy allows all Pod traffic in and out. Whether policies are enforced depends on the
        cluster's network plugin, which the Console cannot see. Rules themselves are not shown.</p>
      {coverage.status !== 'observed' ? <KindNotReleased status={coverage.status} label={coverage.missing}/>
        : !coverage.rows.length ? <StateMessage kind="empty">No Namespaces were observed{namespace ? ` matching ${namespace}` : ''}.</StateMessage>
          : <DataTable label={`NetworkPolicy coverage on ${clusterName}`} rows={coverage.rows} rowKey={row => row.link.uid} columns={policyColumns}/>}
      {coverage.truncated && <p className="workload-scope-note">The NetworkPolicy list reached its bound: a namespace without a listed policy reads Unknown, and counts are lower bounds.</p>}
    </Section>

    <Section id="images" title="Image references">
      <p className="workload-scope-note">Only a digest (<code>@sha256:…</code>) fixes what runs. A tag can be moved; <code>latest</code> or no tag usually is.
        This says nothing about vulnerabilities in an image.</p>
      {refs.status !== 'observed' ? <KindNotReleased status={refs.status} label="Pods"/>
        : !refs.rows.length ? <StateMessage kind="empty">No container images were reported for the released Pods.</StateMessage>
          : <DataTable label={`Image references on ${clusterName}`} rows={refs.rows} rowKey={row => row.image} columns={imageColumns}/>}
      {refs.unreported > 0 && <p className="workload-scope-note">{refs.unreported} containers do not report their image.</p>}
    </Section>

    <div className="posture-columns">
      <Section id="besteffort" title="Pods without resource requests">
        <p className="workload-scope-note">BestEffort Pods set no CPU or memory requests or limits: they are evicted first and can starve their neighbours.</p>
        {qos.status !== 'observed' ? <KindNotReleased status={qos.status} label="Pods"/>
          : !qos.rows.length ? <StateMessage kind="empty">No BestEffort Pods were observed.</StateMessage>
            : <ul className="posture-list">{qos.rows.map(item => <li key={item.uid}>{link(item)}</li>)}</ul>}
      </Section>
      <Section id="kubelet" title="Kubelet versions">
        {namespace && <p className="workload-scope-note" role="note">Nodes are cluster-scoped: the namespace filter does not apply.</p>}
        {kubelets.status !== 'observed' ? <KindNotReleased status={kubelets.status} label="Nodes"/>
          : !kubelets.rows.length ? <StateMessage kind="empty">No Nodes were observed.</StateMessage>
            : <ul className="posture-list">{kubelets.rows.map(row => <li key={row.version}><code>{row.version}</code>
              <span className="addon-muted">{row.nodes.length} {row.nodes.length === 1 ? 'node' : 'nodes'}</span></li>)}</ul>}
        {kubelets.rows.length > 1 && <p className="workload-scope-note">Several kubelet versions are in use. Check them against the supported version skew of your Kubernetes release.</p>}
      </Section>
    </div>

    <Section id="scope" title="Not covered by this view">
      <ul className="posture-gaps">
        <li><strong>Vulnerabilities</strong>: no image or node scanner reports to the Console.</li>
        <li><strong>Policy violations and compliance findings</strong>: no policy engine or benchmark reports to the Console.</li>
        <li><strong>Privilege and host access</strong>: security contexts, privileged containers and host namespaces are not released to the Console.</li>
        <li><strong>RBAC and Secrets</strong>: not part of the resource inventory. NetworkPolicy rules and enforcement are not shown either.</li>
      </ul>
      <p className="workload-scope-note">For receipts of what the platform observed and authorized, see <a className="text-button" href="#/evidence">Evidence &amp; Audit</a>.</p>
    </Section>
  </>
}

export default function SecurityPosture({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [address, setAddressState] = useState(readAddress)
  const setAddress = (next: Address) => { setAddressState(next); writeQuery('#/addons/security-posture', next) }
  useEffect(() => {
    const restore = () => setAddressState(readAddress())
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])
  const scope = useInventoryScope(data, generation, onSessionEnded, address)
  const { cluster, live, name, namespace, state } = scope
  return <>
    <PageHeader eyebrow="Add-on" title="Security Posture"
      description="Read-only security indicators of one cluster, observed in its resource inventory: Pod Security labels, external exposure, image pinning and resource requests."/>
    <section className="workload-inventory security-posture" aria-label="Security Posture">
      <ScopeBar data={data} scope={scope} onCluster={value => setAddress({ cluster: value, namespace: '' })} onNamespace={value => setAddress({ ...address, namespace: value })}>
        Indicators count only what the Console server released to this session. Sessions limited to assigned namespaces see only what Kubernetes
        allows them to list there. The namespace filter only narrows this view.
      </ScopeBar>
      <p className="addon-explainer posture-disclaimer" role="note"><strong>Observed indicators, not findings.</strong> Nothing here is a verified vulnerability,
        policy violation or compliance finding: no scanner or policy engine reports to the Console. An indicator is a prompt to review a configuration.
        The absence of indicators does not mean that a workload is secure.</p>
      {state ?? (live && cluster && <Posture inventory={live} clusterId={cluster.id} clusterName={name} namespace={namespace}/>)}
    </section>
  </>
}
