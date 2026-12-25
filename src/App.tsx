import { metricConfigured, type MetricCategory } from './domain/presentationContract'
import { DataTable } from './ui/DataTable'
import { PageHeader } from './ui/PageHeader'
import { StateMessage } from './ui/StateMessage'
import { ScopeSelect } from './ui/ScopeSelect'
import { ClusterAccess } from './kubeconfig/ClusterAccess'
import { ClusterConnectionActions, useDeregisterTargets } from './enrollment/ClusterConnectionActions'
import { useCanRegister } from './enrollment/connectionApi'
import { RegisterObservedCluster } from './enrollment/RegisterObservedCluster'
import { displayValues } from './displayValues'
import { evidenceTitle, evidenceSummary } from './evidenceDisplay'
import { operatorWarnings } from './operatorWarnings'
import { formatObservedAt } from './formatObservedAt'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { capabilityPresentation, clusterPresentation, clusterReadinessPresentation, conservativeVerdict, evidencePresentation, lifecycleObservationVerdict, observationPresentation, observedText, observationWarningTitle, observedClusterReadiness, overviewPresentation, placementPresentation } from './observationPresentation'
import { useObservationSnapshot } from './useObservationSnapshot'
import { VirtualMachineInventoryView } from './virtualMachineInventory'
import { useConnectedVirtualMachines } from './useConnectedVirtualMachines'
import { KubernetesWorkloadInventory } from './workloadInventory'
import { useWorkloadInventory } from './useWorkloadInventory'
import { ClusterHealth, ClusterResources, FleetReadiness } from './clusterHealth'
import { fleetReadiness, GAP_LABEL, resourceSummary, restrictedProjection, workloadHealth, type Gap } from './clusterHealthModel'
import { useResourceInventory, type ResourceInventoryView } from './addons/resourceExplorer/useResourceInventory'
import AuthEntry, { type PrototypeSession } from './auth/AuthEntry'
import { sessionMethodLabel } from './auth/sessionLabel'
import DiagnosticWidget from './DiagnosticWidget'
import { PoweredBy, useBrandTerms, useBranding } from './branding/BrandingContext'
import { useDeploymentPolicy } from './deploymentPolicy'
import DeveloperWorkspaces from './workspaces/DeveloperWorkspaces'
import { consoleAuth, ConsoleAuthError, type ConsoleAuthClient } from './auth/authClient'
import { clearInvestigationHistory } from './investigations/aiHub/history'
import { consoleData, consoleDataMode } from './data/consoleData'
import type { WorkloadDeployment, WorkloadInventory } from '../bff/workloadInventory.mjs'
import type { VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import { platformFixture } from './data/fixtures'
import { previewContentEnabled, prototypesVisible } from './previewContent'
import { ConsoleDataError } from './data/bffAdapter'
import type { AgentDefinition, Capability, Cluster, EvidenceRef, ExternalClusterConnection, ExternalClusterManagementMode, ExternalClusterRegistrationDraft, PlatformSnapshot, Readiness, WorkloadClaim } from './domain/contracts'

import { kubeconfigClusterId, localKubeconfig, localKubeconfigCluster } from './kubeconfig/localConfig'
import { wjaxLocalPreviewEnabled } from './wjax/localPreview'
import LocalUsers from './identity/LocalUsers'
import SetPassword from './identity/SetPassword'
import FirstSetup from './identity/FirstSetup'
import { localUsersEnabled, setupRequired } from './identity/localUsersClient'
import { AddOns, AddOnsNavLink } from './addons/AddOns'
import { Settings } from './settings/Settings'
import { GitOpsSkillsPreview, PlannedBadge } from './roadmap/GitOpsSkillsPreview'

// Excluded from production builds; fetched only when this local demo route opens.
const GetKubeconfig = import.meta.env.DEV ? lazy(() => import('./kubeconfig/GetKubeconfig')) : null
const WjaxClusterView = import.meta.env.DEV ? lazy(() => import('./wjax/WjaxClusterView')) : null
const fixtureOkaiUi = import.meta.env.MODE === 'okai-fixture'
const liveOkaiUi = import.meta.env.VITE_CONSOLE_DATA_MODE === 'bff'
  && import.meta.env.VITE_CONSOLE_AUTH_MODE === 'breakglass'
const productUi = import.meta.env.VITE_CONSOLE_DATA_MODE === 'bff' &&
  (import.meta.env.VITE_CONSOLE_AUTH_MODE === 'local-oidc' || import.meta.env.VITE_CONSOLE_AUTH_MODE === 'local' || import.meta.env.VITE_CONSOLE_AUTH_MODE === 'oidc')
const ProductHub = productUi && !fixtureOkaiUi ? lazy(() => import('./investigations/aiHub/Hub')) : null
const ObservedAsk = productUi && !fixtureOkaiUi ? lazy(() => import('./investigations/ObservedAsk')) : null
const AskOkai = fixtureOkaiUi || liveOkaiUi ? lazy(() => import('./investigations/AskOkai')) : null
const WorkloadInvestigationLinks = fixtureOkaiUi || liveOkaiUi
  ? lazy(() => import('./investigations/AskOkai').then(({ WorkloadInvestigationLinks }) => ({ default: WorkloadInvestigationLinks }))) : null
const OkAiHub = fixtureOkaiUi || liveOkaiUi ? lazy(() => import('./investigations/OkAiHub')) : null
const UserProjectManagement = import.meta.env.DEV ? lazy(() => import('./identity/UserProjectManagement')) : null

type OkAiPage = 'ok-ai' | 'ask-okai'
type Page = OkAiPage | 'wjax' | 'users' | 'local-users' | 'set-password' | 'overview' | 'clusters' | 'virtual-machines' | 'workloads' | 'agents' | 'workspaces' | 'capabilities' | 'evidence' | 'register' | 'register-lifecycle' | 'addons' | 'settings' | 'gitops-skills'
type IconName = Exclude<Page, 'wjax' | 'register-lifecycle' | 'local-users' | 'set-password' | OkAiPage> | 'search' | 'bell' | 'chevron' | 'shield' | 'cube' | 'arrow' | 'menu' | 'x' | 'check' | 'clock' | 'external' | 'code' | 'terminal' | 'spark' | 'sun' | 'moon' | 'sunrise' | 'panel'

const APPEARANCES = [
  { id: 'light', label: 'Light (Ice Blue)', icon: 'sun' },
  { id: 'dark', label: 'Midnight', icon: 'moon' },
  { id: 'solar', label: 'Solarized Light', icon: 'sunrise' },
] as const

type Appearance = typeof APPEARANCES[number]['id']
const DEFAULT_APPEARANCE: Appearance = 'solar'

const publicDemoBuild = () => import.meta.env.VITE_CONSOLE_PUBLIC_DEMO === 'true'

const NAV: Array<{ id: Exclude<Page, 'wjax' | 'register-lifecycle' | 'local-users' | 'set-password' | OkAiPage>; label: string; caption: string; planned?: boolean }> = [
  { id: 'overview', label: 'Platform Overview', caption: 'Fleet & posture' },
  { id: 'clusters', label: 'Clusters', caption: 'Health, resources & access' },
  { id: 'virtual-machines', label: 'Virtual Machines', caption: 'Infrastructure inventory' },
  { id: 'workloads', label: 'Workloads', caption: 'Deployments & placement' },
  { id: 'agents', label: 'AI Agents', caption: 'Catalog & deployments' },
  { id: 'workspaces', label: 'Developer Workspaces', caption: 'Preview · code & evidence' },
  { id: 'capabilities', label: 'Capabilities', caption: 'Platform capabilities' },
  { id: 'evidence', label: 'Evidence & Audit', caption: 'Receipts & provenance' },
  // Roadmap preview (OK-270 Track A): a static page with no data source, offered to every signed-in user in every mode.
  { id: 'gitops-skills', label: 'GitOps and Skills', caption: 'Skills-as-Code', planned: true },
]

// Live mode offers only pages backed by a real integration. Developer Workspaces and AI Agents are prototypes;
// Capabilities appears once its source reports data; Virtual Machines is always offered and explains its own state.
// GitOps and Skills is a static roadmap preview that promises no data, so live mode keeps it. Fixture and demo builds
// show all.
const navigation = (data?: PlatformSnapshot) => NAV.filter((item) => {
  if (prototypesVisible()) return true
  if (item.id === 'workspaces' || item.id === 'agents') return false
  if (!data || data.source !== 'bff') return true
  if (item.id === 'capabilities') return capabilitiesConfigured(data)
  return true
})

// A capability source that reported nothing is not configured; stale capabilities keep their last observation.
const capabilitiesConfigured = (data: PlatformSnapshot) => data.capabilities.length > 0 ||
  data.clusters.some((cluster) => (cluster.capabilityDetails?.length ?? 0) > 0)

// Cluster detail has its own address, #/clusters/<id>, so it survives reload and can be shared or bookmarked.
const clusterIdFromHash = () => {
  const [route, id] = window.location.hash.replace('#/', '').split('/')
  if (route !== 'clusters' || !id) return undefined
  try { return decodeURIComponent(id) } catch { return undefined }
}
const clusterHash = (id: string) => `#/clusters/${encodeURIComponent(id)}`

// UI preference only: the collapsed sidebar flag. No identity, session or credential data is kept in browser storage.
const NAV_COLLAPSED_KEY = 'openkubes-console.sidebar-collapsed'
const readNavCollapsed = () => { try { return window.localStorage.getItem(NAV_COLLAPSED_KEY) === 'true' } catch { return false } }
const writeNavCollapsed = (collapsed: boolean) => {
  try { if (collapsed) window.localStorage.setItem(NAV_COLLAPSED_KEY, 'true'); else window.localStorage.removeItem(NAV_COLLAPSED_KEY) } catch { /* storage blocked: session only */ }
}

const pageFromHash = (): Page => {
  const value = window.location.hash.replace('#/', '').split('/')[0] as Page
  if ((fixtureOkaiUi || liveOkaiUi || productUi) && (value === 'ok-ai' || value === 'ask-okai')) return value
  if (value === 'wjax' && wjaxLocalPreviewEnabled) return 'wjax'
  if (value === 'users' && wjaxLocalPreviewEnabled) return 'users'
  if ((value === 'local-users' || value === 'set-password') && localUsersEnabled) return value
  if (value === 'addons') return 'addons'
  if (value === 'settings') return 'settings'
  return [...navigation().map((item) => item.id), 'register', 'register-lifecycle'].includes(value) ? value : 'overview'
}

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactNode> = {
    users: <><path d="M12 3 20 6v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-3Z"/><path d="m9 12 2 2 4-5"/></>,

    overview: <><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></>,
    clusters: <><path d="m12 3 8 4.5-8 4.5-8-4.5L12 3Z"/><path d="m4 12 8 4.5 8-4.5"/><path d="m4 16.5 8 4.5 8-4.5"/></>,
    addons: <><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><path d="M17.5 14v7M14 17.5h7"/></>,
    'virtual-machines': <><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4M7 8h10m-10 4h3"/></>,
    workloads: <><path d="M4 5h16v14H4z"/><path d="M4 9h16M8 3v4M16 3v4"/></>,
    agents: <><circle cx="12" cy="8" r="4"/><path d="M5 21v-2a7 7 0 0 1 14 0v2M8 8H5m14 0h-3M12 4V2"/><circle cx="10.5" cy="8" r=".5" fill="currentColor"/><circle cx="13.5" cy="8" r=".5" fill="currentColor"/></>,
    workspaces: <><rect x="3" y="4" width="18" height="14" rx="2"/><path d="m8 8-3 3 3 3m8-6 3 3-3 3M9 21h6m-3-3v3"/></>,
    capabilities: <><path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3m13 5h3a2 2 0 0 0 2-2v-3"/><circle cx="12" cy="12" r="4"/></>,
    evidence: <><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13l2 2 4-5"/></>,
    'gitops-skills': <><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-11.5 7.5"/></>,
    register: <><path d="M4 7.5 12 3l8 4.5-8 4.5-8-4.5Z"/><path d="M4 12l8 4.5 8-4.5M4 16.5l8 4.5 8-4.5"/><path d="M19 3v5M16.5 5.5h5"/></>,
    search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></>,
    bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></>,
    chevron: <path d="m9 18 6-6-6-6"/>,
    shield: <><path d="M12 3 20 6v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-3Z"/><path d="m9 12 2 2 4-5"/></>,
    cube: <><path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 7 9 5v10l-9-5V7Zm18 0-9 5v10l9-5V7Z"/></>,
    arrow: <path d="M5 12h14m-5-5 5 5-5 5"/>,
    menu: <path d="M4 7h16M4 12h16M4 17h16"/>,
    x: <path d="m6 6 12 12M18 6 6 18"/>,
    check: <path d="m5 12 4 4L19 6"/>,
    sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></>,
    moon: <path d="M20 15.1A8.4 8.4 0 0 1 8.9 4a8.6 8.6 0 1 0 11.1 11.1Z"/>,
    sunrise: <path d="M3 19h18M6 16h12m-10 0a4 4 0 0 1 8 0m-4-9v2M5 10l1.5 1.5m11 0L19 10"/>,
    clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
    external: <><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 13v6H5V6h6"/></>,
    code: <><path d="m8 9-4 3 4 3m8-6 4 3-4 3m-2-9-4 12"/></>,
    terminal: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/></>,
    settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></>,
    panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
    spark: <><path d="m12 3 1.4 4.1L17.5 8.5l-4.1 1.4L12 14l-1.4-4.1-4.1-1.4 4.1-1.4L12 3Z"/><path d="m18 15 .8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15Z"/></>,
  }
  return <svg aria-hidden="true" className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

function AppearanceSelector({ value, onChange }: { value: Appearance; onChange: (value: Appearance) => void }) {
  return <fieldset className="appearance-selector">
    <legend className="sr-only">Appearance</legend>
    {APPEARANCES.map(({ id, label, icon }) => <label key={id} title={label}>
      <input className="sr-only" type="radio" name="appearance" checked={id === value} onChange={() => onChange(id)}/>
      <span className="appearance-option"><Icon name={icon} size={16}/><span className="sr-only">{label}</span></span>
    </label>)}
  </fieldset>
}

function StatusBadge({ status }: { status: Readiness | 'Approved' | 'Denied' | 'Supported' | 'Read only' | 'Incompatible' }) {
  const icon = status === 'Ready' || status === 'Approved' || status === 'Supported' ? 'check' : status === 'Pending' ? 'clock' : 'x'
  return <span className={`status status-${status.toLowerCase().replace(' ', '-')}`}><Icon name={icon} size={13}/>{status}</span>
}

function hasUnverifiedManagementLifecycle(cluster: Cluster, current: boolean) {
  return current && cluster.role === 'Management plane' && cluster.compatibility === 'Read only' && cluster.readiness === 'Unknown'
}

function ObservationLabel({ presentation }: { presentation: ReturnType<typeof observationPresentation> }) {
  return <span className="observation-label">{presentation.current && <span className="live-dot"/>}{presentation.label}</span>
}

function EvidenceOutcome({ item, fixture = false }: { item: EvidenceRef; fixture?: boolean }) {
  const presentation = evidencePresentation(item, fixture)
  if (fixture) return <StatusBadge status={item.outcome}/>
  return <span><ObservationLabel presentation={presentation}/>{(item.freshness !== 'Current' && item.outcome !== 'Unknown') || presentation.stale || (item.immutable && presentation.verdict !== 'Unknown')
    ? <span className="status status-unknown">Last observed: {item.outcome}</span>
    : <StatusBadge status={presentation.verdict === 'Unknown' ? 'Unknown' : item.outcome}/>}</span>
}

function FreshnessWarning({ data, freshness, title, explanation }: { data: PlatformSnapshot; freshness?: PlatformSnapshot['freshness']; title?: string; explanation?: string }) {
  if (!title && freshness === 'Current' && !(data.warnings?.length)) return null
  return <div className="data-warning" role="status"><Icon name="clock"/><div><strong>{title ?? (freshness === 'Stale' ? 'Some observations are stale' : freshness !== 'Current' ? 'Observation unavailable - readiness Unknown' : 'Platform data is partially degraded')}</strong><span>{operatorWarnings(data.warnings) || 'Readiness is limited to available observations.'}</span>{explanation && <span>{explanation}</span>}</div></div>
}

function ObservationWarning({ data }: { data: PlatformSnapshot }) {
  const presentation = overviewPresentation(data)
  const management = data.overview?.managementPlane
  const explanation = management?.readiness === 'Unknown' && management.revision === 'not-observed-by-hosting-source'
    ? 'This source observes the hosting cluster. Management-plane readiness remains Unknown.'
    : undefined
  return <FreshnessWarning data={data} freshness={presentation.verdict} title={observationWarningTitle(data)} explanation={explanation}/>
}

function Metric({ label, value, note, tone = 'blue' }: { label: string; value: string | number; note: string; tone?: string }) {
  return <article className={`metric metric-${tone}`}><div className="metric-top"><span>{label}</span><span className="metric-mark"/></div><strong>{value}</strong><small>{note}</small></article>
}

const PageTitle = PageHeader

function EvidenceLink({ id, evidence, onSelect }: { id: string; evidence: EvidenceRef[]; onSelect: (item: EvidenceRef) => void }) {
  const item = evidence.find((entry) => entry.id === id)
  if (!item) return null
  return <button className="evidence-link" title={`${evidenceTitle(item)} · ${item.revision}`} onClick={() => onSelect(item)}><Icon name="evidence" size={15}/><span className="sr-only">Evidence: </span><span className="evidence-link-label">{evidenceTitle(item)}</span><Icon name="chevron" size={14}/></button>
}

function BrandMark() {
  const { logoUrl } = useBranding()
  return <img src={logoUrl} alt=""/>
}

function EmptyLoading() {
  return <main className="loading"><BrandMark/><p>Loading your platform…</p></main>
}

function AuthLoading() {
  return <main className="loading"><BrandMark/><p>Checking secure Console session…</p></main>
}

function DemoSessionNotice({ title }: { title: string }) {
  return <main className="loading load-failure" lang="de" aria-labelledby="demo-session-title">
    <BrandMark/>
    <h1 id="demo-session-title">{title}</h1>
    <p>Starte die lokale Demo im Console-Checkout neu. Der Launcher öffnet ein Chromium-Fenster mit einer frischen Demo-Sitzung.</p>
    <p>Beende die laufende Demo mit <code>make okai-stop</code>. Starte dann <code>make okai-demo</code> für den Mock oder <code>make okai-demo-local</code> für Ollama.</p>
  </main>
}

// `account` is the signed-in session's exit (F-2): a FORBIDDEN or unavailable observation replaces the shell, so the
// sidebar sign-out is gone and this is the only way to end the session or switch accounts.
function LoadFailure({ error, retry, account }: { error: ConsoleDataError; retry: () => void; account?: ReactNode }) {
  return <main className="loading load-failure" role="alert"><BrandMark/><span className="eyebrow">Read-only Console</span><h1>Platform data is unavailable</h1><p>{error.message}</p><small>{error.code}{error.correlationId ? ` · Correlation ID ${error.correlationId}` : ''}</small>{error.retryable && <button className="primary-button" onClick={retry}>Retry safely</button>}{account}</main>
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return <StateMessage kind="empty" title={title}>{description}</StateMessage>
}

function clusterPlaneLabel(cluster: Cluster): string {
  if (cluster.role === 'Management plane') return 'Management plane'
  if (cluster.profile.toLowerCase().includes('infrastructure host')) return 'Infra plane'
  return 'Worker power'
}

function OverviewMetric({ suppressed, ...props }: Parameters<typeof Metric>[0] & { suppressed: boolean }) {
  return <Metric {...props} value={suppressed ? 'Unavailable' : props.value} note={suppressed ? 'Not available while observations are incomplete' : props.note}/>
}

function Overview({ data, generation, onSessionEnded, openCluster, openEvidence, publicDemo = false }: { data: PlatformSnapshot; generation: number; onSessionEnded: () => void; openCluster: (c: Cluster) => void; openEvidence: (e: EvidenceRef) => void; publicDemo?: boolean }) {
  const branding = useBranding()
  const terms = useBrandTerms()
  const ready = data.clusters.filter((cluster) => cluster.readiness === 'Ready').length
  const presentation = overviewPresentation(data)
  const overview = data.overview
  const observedMetric = (value: number | null) => value ?? 'Unavailable'
  // Categories no source observes have no card. Fixture data keeps its demo metrics.
  const configured = (category: MetricCategory) => overview ? metricConfigured(overview, category) : data.source !== 'bff'
  return <>
    <PageTitle eyebrow="Overview" title={`Welcome to ${branding.productShortName}`} description={publicDemo ? `Explore a simulated sovereign ${terms.platformNoun} platform through contracts, clusters, and evidence.` : `One evidence-backed view across your sovereign ${terms.platformNoun} platforms.`} action={<span className="snapshot"><ObservationLabel presentation={presentation}/> · {data.source === 'bff' ? 'Console server · ' : ''}{formatObservedAt(data.generatedAt)}</span>}/>
    <ObservationWarning data={data}/>
    {data.source === 'bff' && data.evidence.some(item => item.immutable) && <p className="receipt-note">Immutable Evidence receipts are retained separately from mutable observations.</p>}
    <section className="metrics-grid" aria-label="Platform metrics">
      <OverviewMetric suppressed={!presentation.clustersCurrent} label="Clusters" value={overview?.clusters.total ?? data.clusters.length} note={`${overview?.clusters.ready ?? ready} ready · ${overview ? Number(overview.managementPlane !== null) : 1} management plane`} tone="blue"/>
      {configured('capabilities') && <OverviewMetric suppressed={!presentation.current} label="Capabilities" value={overview?.capabilities ? observedMetric(overview.capabilities.total) : data.capabilities.length} note={`${overview?.capabilities ? observedMetric(overview.capabilities.ready) : 5} conformant · ${overview?.capabilities ? observedMetric(overview.capabilities.pending) : 2} converging`} tone="green"/>}
      {configured('workloadClaims') && <OverviewMetric suppressed={!presentation.current} label="Workload claims" value={overview?.workloadClaims ? observedMetric(overview.workloadClaims.total) : data.claims.length} note={`${overview?.workloadClaims ? observedMetric(overview.workloadClaims.ready) : 1} ready · ${overview?.workloadClaims ? observedMetric(overview.workloadClaims.pending) : 2} in progress`} tone="orange"/>}
      {configured('openFindings') && <OverviewMetric suppressed={!presentation.current} label="Open findings" value={overview?.openFindings ? observedMetric(overview.openFindings.total) : 2} note={`${overview?.openFindings ? observedMetric(overview.openFindings.critical) : 0} critical policy violations`} tone="red"/>}
    </section>
    {data.clusters.length > 0 && <FleetReadiness readiness={fleetReadiness(overview?.clusters, data.clusters.map(cluster => observedClusterReadiness(cluster, data)), presentation.clustersCurrent)}/>}
    {data.clusters.length > 0 && <FleetResources data={data} generation={generation} onSessionEnded={onSessionEnded} openCluster={openCluster}/>}
    <section className="section-block">
      <div className="section-heading"><div><span className="eyebrow">Fleet</span><h2>Cluster posture</h2></div><button className="text-button" onClick={() => window.location.hash = '#/clusters'}>View all clusters <Icon name="arrow" size={16}/></button></div>
      {data.clusters.length === 0 ? <EmptyState title="No clusters yet" description="No clusters are registered or visible to you yet. Readiness appears once a cluster reports in."/> : <div className="cluster-grid">
        {data.clusters.map((cluster) => <article key={cluster.id} className={`cluster-card ${cluster.role === 'Management plane' ? 'management' : ''}`}>
          {cluster.role === 'Management plane'
            ? <div className="management-ribbon"><Icon name="shield" size={13}/> {clusterPlaneLabel(cluster)}</div>
            : <div className={`plane-ribbon ${cluster.profile.toLowerCase().includes('infrastructure host') ? 'infra-ribbon' : 'worker-ribbon'}`}><Icon name="cube" size={13}/> {clusterPlaneLabel(cluster)}</div>}
          <button className="card-main" onClick={() => openCluster(cluster)}>
            <div className="cluster-card-head"><div className="cluster-symbol"><Icon name="cube" size={21}/></div><StatusBadge status={observedClusterReadiness(cluster, data)}/></div>
            <h3>{cluster.name}</h3><p>{cluster.profile}</p><ObservationLabel presentation={clusterPresentation(cluster, data)}/>
            <dl className="mini-spec"><div><dt>Provider</dt><dd>{cluster.provider}</dd></div><div><dt>Region</dt><dd>{cluster.region}</dd></div><div><dt>Version</dt><dd>{cluster.version}</dd></div></dl>
          </button>
          <footer><span>{cluster.capabilityCount ?? cluster.capabilities.length} capabilities</span><EvidenceLink id={cluster.evidenceId} evidence={data.evidence} onSelect={openEvidence}/></footer>
        </article>)}
      </div>}
    </section>
    <section className="two-column section-block">
      <article className="panel"><div className="panel-title"><div><span className="eyebrow">Claims</span><h2>Recent placements</h2></div><span className="count-badge">{data.claims.length}</span></div>{data.claims.map((claim) => <button className="activity-row" key={claim.id} onClick={() => window.location.hash = '#/workloads'}><span className="activity-icon"><Icon name="workloads" size={17}/></span><span className="activity-copy"><strong>{claim.name}</strong><small>{claim.owner} → {claim.targetCluster}</small><ObservationLabel presentation={placementPresentation(claim, data)}/></span><StatusBadge status={data.source === 'bff' && !placementPresentation(claim, data).current ? 'Unknown' : claim.readiness}/><Icon name="chevron" size={16}/></button>)}</article>
      <article className="panel trust-panel"><div className="panel-title"><div><span className="eyebrow">Trust model</span><h2>What informs platform readiness?</h2></div><Icon name="shield" size={22}/></div><p>Every status shown here comes from a recent cluster observation or a recorded evidence receipt, never from an assumption.</p><div className="trust-chain"><span>Intent</span><i/><span>Observed</span><i/><span>Evidence</span></div><button className="secondary-button" onClick={() => window.location.hash = '#/evidence'}>Explore evidence chain <Icon name="arrow" size={16}/></button></article>
    </section>
  </>
}

// Platform Overview resource figures per visible cluster, from each cluster's authorized resource-inventory read (the
// same read as the Resource Explorer). Reads are capped so the overview never fans out across a large fleet.
const FLEET_RESOURCE_LIMIT = 6
type FleetResourceResult = { summary?: ReturnType<typeof resourceSummary>, state: Gap, sample: boolean }

function ResourceProbe({ cluster, data, generation, onSessionEnded, onResult }: {
  cluster: Cluster, data: PlatformSnapshot, generation: number, onSessionEnded: () => void, onResult: (id: string, result: FleetResourceResult) => void,
}) {
  const view = useResourceInventory(data, generation, cluster, onSessionEnded)
  const state: Gap = view.loading ? 'loading' : view.stale ? 'stale' : view.denied ? 'withheld' : view.failed || view.unavailable ? 'unavailable' : 'not-reported'
  const summary = useMemo(() => view.live && resourceSummary(view.live.kinds), [view.live])
  useEffect(() => { onResult(cluster.id, { summary, state, sample: view.sample }) }, [cluster.id, summary, state, view.sample, onResult])
  return null
}

const resourceCell = (result: FleetResourceResult | undefined, key: keyof ReturnType<typeof resourceSummary>) => {
  const value = result?.summary?.[key]
  if (!value) return <span className="fleet-resource-gap">{GAP_LABEL[result?.state ?? 'loading']}</span>
  if (value.state !== 'observed') return <span className="fleet-resource-gap">{GAP_LABEL[value.state]}</span>
  const more = value.value.truncated ? '+' : ''
  return value.value.good === null ? `${value.value.total}${more}` : <>{value.value.good}<span className="fleet-resource-of"> / {value.value.total}{more}</span></>
}

function FleetResources({ data, generation, onSessionEnded, openCluster }: {
  data: PlatformSnapshot, generation: number, onSessionEnded: () => void, openCluster: (cluster: Cluster) => void,
}) {
  const [results, setResults] = useState<Record<string, FleetResourceResult>>({})
  const onResult = useCallback((id: string, result: FleetResourceResult) => setResults(current => ({ ...current, [id]: result })), [])
  const clusters = data.clusters.slice(0, FLEET_RESOURCE_LIMIT)
  const sample = clusters.some(cluster => results[cluster.id]?.sample)
  return <section className="section-block fleet-resources" aria-labelledby="fleet-resources-heading">
    {clusters.map(cluster => <ResourceProbe key={cluster.id} cluster={cluster} data={data} generation={generation} onSessionEnded={onSessionEnded} onResult={onResult}/>)}
    <div className="section-heading"><div><span className="eyebrow">Resources</span><h2 id="fleet-resources-heading">Cluster resources</h2></div></div>
    <DataTable label="Cluster resources" className="fleet-resources-table" rows={clusters} rowKey={cluster => cluster.id} columns={[
      { id: 'cluster', header: 'Cluster', rowHeader: true, cell: cluster => <button type="button" className="text-button" onClick={() => openCluster(cluster)}>{cluster.name}</button> },
      { id: 'nodes', header: 'Nodes ready', numeric: true, cell: cluster => resourceCell(results[cluster.id], 'nodes') },
      { id: 'namespaces', header: 'Namespaces', numeric: true, secondary: true, cell: cluster => resourceCell(results[cluster.id], 'namespaces') },
      { id: 'pods', header: 'Pods ready', numeric: true, cell: cluster => resourceCell(results[cluster.id], 'pods') },
      { id: 'deployments', header: 'Deployments available', numeric: true, secondary: true, cell: cluster => resourceCell(results[cluster.id], 'deployments') },
    ]}/>
    <p className="health-coverage">{sample ? 'Sample data in fixture mode. ' : ''}Counted from each cluster's latest resource inventory. &ldquo;Not reported&rdquo; means the cluster does not report that resource; &ldquo;Hidden&rdquo; means you don&apos;t have access.
      {data.clusters.length > FLEET_RESOURCE_LIMIT ? ` Showing the first ${FLEET_RESOURCE_LIMIT} of ${data.clusters.length} clusters; open a cluster for its resources.` : ''}</p>
  </section>
}

const CLUSTER_FILTERS = ['All', 'Ready', 'Attention'] as const
const CLUSTER_SORTS = ['Name', 'Readiness', 'Freshness'] as const

type ClusterListControls = {
  query: string
  filter: typeof CLUSTER_FILTERS[number]
  sort: typeof CLUSTER_SORTS[number]
}

const initialClusterList: ClusterListControls = { query: '', filter: 'All', sort: 'Name' }
const clusterNameOrder = new Intl.Collator('en', { sensitivity: 'base', numeric: true })
const readinessOrder: Record<Readiness, number> = { Ready: 0, Pending: 1, Failed: 2, Unknown: 3 }
const freshnessOrder = { Current: 0, Stale: 1, Unknown: 2 }

function Clusters({ data, controls, onControlsChange, returnToClusterId, openCluster, openEvidence, connectionActions, canRegister }: {
  data: PlatformSnapshot
  controls: ClusterListControls
  onControlsChange: (controls: ClusterListControls) => void
  returnToClusterId?: string
  openCluster: (cluster: Cluster) => void
  openEvidence: (item: EvidenceRef) => void
  connectionActions: (cluster: Cluster) => ReactNode
  canRegister: boolean
}) {
  const search = useRef<HTMLInputElement>(null)
  const returnTarget = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (returnToClusterId) (returnTarget.current ?? search.current)?.focus()
  }, [returnToClusterId])

  const query = controls.query.trim().toLowerCase()
  const matches = data.clusters
    .filter((cluster) => [cluster.name, cluster.region, cluster.provider].some((value) => value.toLowerCase().includes(query)))
    .map((cluster) => {
      const presentation = clusterPresentation(cluster, data)
      const status = observedClusterReadiness(cluster, data)
      return { cluster, presentation, status }
    })
  const ready = matches.filter(({ status }) => status === 'Ready').length
  const counts = { All: matches.length, Ready: ready, Attention: matches.length - ready }
  const rows = matches.filter(({ status }) => controls.filter === 'All' || (status === 'Ready') === (controls.filter === 'Ready'))
  rows.sort((a, b) => {
    const order = controls.sort === 'Readiness' ? readinessOrder[a.status] - readinessOrder[b.status]
      : controls.sort === 'Freshness' ? freshnessOrder[a.presentation.verdict] - freshnessOrder[b.presentation.verdict] : 0
    return order || clusterNameOrder.compare(a.cluster.name, b.cluster.name) || a.cluster.id.localeCompare(b.cluster.id, 'en')
  })

  return <>
    <PageTitle eyebrow="Fleet" title="Clusters" description="Readiness, resources and evidence for the clusters you can access." action={canRegister ? <a className="secondary-button" href="#/register"><Icon name="register"/>Register Existing Cluster</a> : undefined}/>
    <ObservationWarning data={data}/>
    {wjaxLocalPreviewEnabled && (
      <section aria-label="W-JAX local kind lab" style={{ padding: '18px 20px', marginBottom: 18, border: '1px solid #65a5d255', borderRadius: 12, background: '#e8f5ff' }}>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div>
            <strong style={{ color: '#15375b' }}>kind-wjax-demo · Local lab</strong>
            <div style={{ marginTop: 5, color: '#37546c', fontSize: 13 }}>Read-only Kubernetes observation · Namespace wjax-demo · Not included in fixture cluster totals</div>
          </div>
          <a href="#/wjax" style={{ borderRadius: 8, padding: '10px 14px', color: '#fff', background: '#1059b2', textDecoration: 'none', fontWeight: 600 }}>View Deployments &amp; Pods →</a>
        </div>
      </section>
    )}
    <div className="filter-bar cluster-toolbar">
      <label className="search-field"><Icon name="search"/><span className="sr-only">Search clusters</span><input ref={search} placeholder="Search name, region or provider" value={controls.query} onChange={(event) => onControlsChange({ ...controls, query: event.target.value })}/></label>
      <div className="cluster-filters" role="group" aria-label="Cluster status">
        {CLUSTER_FILTERS.map((filter) => <button key={filter} type="button" className={`filter-chip${filter === controls.filter ? ' active' : ''}`} aria-pressed={filter === controls.filter} onClick={() => onControlsChange({ ...controls, filter })}>{filter} · {counts[filter]}</button>)}
      </div>
      <label className="cluster-sort"><span>Sort by</span><select value={controls.sort} onChange={(event) => onControlsChange({ ...controls, sort: event.target.value as ClusterListControls['sort'] })}>
        {CLUSTER_SORTS.map((sort) => <option key={sort}>{sort}</option>)}
      </select></label>
    </div>
    <p className="cluster-list-summary" role="status">{rows.length} {rows.length === 1 ? 'cluster' : 'clusters'} shown · {data.source === 'bff' ? 'Console BFF · Read only' : 'Fixture data'}</p>
    {rows.length > 0 ? <DataTable label="Cluster inventory" className="table-panel cluster-table" rows={rows} rowKey={row => row.cluster.id}
      rowClassName={({ cluster }) => `table-row${cluster.role === 'Management plane' ? ' management-row' : ''}`}
      columns={[
        { id: 'cluster', header: 'Cluster', rowHeader: true, ariaSort: controls.sort === 'Name' ? 'ascending' : undefined,
          cell: ({ cluster }) => <><button ref={cluster.id === returnToClusterId ? returnTarget : undefined} className="cluster-name-cell" aria-label={`Open ${cluster.name}`} onClick={() => openCluster(cluster)}><span className="cluster-symbol small"><Icon name={cluster.role === 'Management plane' ? 'shield' : 'cube'} size={18}/></span><span><strong>{cluster.name}</strong><small>{cluster.version} · {cluster.region}</small></span><Icon name="chevron" size={14}/></button>{connectionActions(cluster)}</> },
        { id: 'role', header: 'Role & profile', secondary: true, cell: ({ cluster }) => <><strong>{cluster.role}</strong><small>{cluster.profile}</small></> },
        { id: 'provider', header: 'Provider', secondary: true, cell: ({ cluster }) => cluster.provider },
        { id: 'readiness', header: 'Readiness', ariaSort: controls.sort !== 'Name' ? 'other' : undefined,
          cell: ({ cluster, presentation, status }) => <>{cluster.lifecycleEvidenceId && <small>Lifecycle readiness</small>}<StatusBadge status={status}/>
            {!cluster.lifecycleEvidenceId && hasUnverifiedManagementLifecycle(cluster, presentation.current) && <small>Lifecycle unverified</small>}
            {cluster.lifecycleEvidenceId && <small>Kubernetes health · {presentation.current ? data.evidence.find(item => item.id === cluster.evidenceId)?.outcome ?? 'Unknown' : 'Unknown'}</small>}
            <ObservationLabel presentation={presentation}/></> },
        { id: 'evidence', header: 'Evidence', cell: ({ cluster }) => <><EvidenceLink id={cluster.evidenceId} evidence={data.evidence.filter((item) => item.cluster === cluster.id || item.cluster === cluster.name)} onSelect={openEvidence}/>{cluster.lifecycleEvidenceId && <EvidenceLink id={cluster.lifecycleEvidenceId} evidence={data.evidence} onSelect={openEvidence}/>}</> },
      ]}/>
      : <section className="table-panel"><EmptyState title={data.clusters.length === 0 ? 'No clusters available' : 'No clusters match'} description={data.clusters.length === 0 ? 'No clusters are visible to this session yet. Clusters appear here once they are registered and, for developers, assigned to you by a platform administrator.' : 'Try a different search or status filter.'}/></section>}
  </>
}

const CLUSTER_TABS = ['Overview', 'Lifecycle', 'Capabilities', 'Evidence', 'Workloads', 'Changes'] as const
// Change proposals have no backend yet; live mode omits the Changes tab.
// Workloads appears only when the cluster reports a workload inventory (observed or unavailable).
const clusterTabs = (workloads: boolean) => CLUSTER_TABS.filter((item) =>
  (item !== 'Changes' || prototypesVisible()) && (item !== 'Workloads' || workloads))
type ClusterTab = typeof CLUSTER_TABS[number] | 'Virtual Machines' | 'Access'

// The cluster's own VM inventory. Absent (no KubeVirt or no configuration) hides the tab; live mode has no fixture fallback.
function useClusterVirtualMachines(cluster: Cluster, data: PlatformSnapshot) {
  const [loaded, setLoaded] = useState<{ key: string; inventory?: VirtualMachineInventory }>()
  const key = data.source === 'bff' && consoleData.getVirtualMachineInventory ? `${cluster.id}:${data.generatedAt}` : undefined
  useEffect(() => {
    if (!key || !consoleData.getVirtualMachineInventory) return
    const controller = new AbortController()
    void consoleData.getVirtualMachineInventory(cluster.id, controller).then((inventory) => {
      if (!controller.signal.aborted) setLoaded({ key, inventory })
    }).catch(() => {
      if (!controller.signal.aborted) setLoaded({ key })
    })
    return () => controller.abort()
  }, [cluster.id, key])
  return key && loaded?.key === key ? loaded.inventory : undefined
}

// Evidence for an observed Deployment: its placement claim, matched to the exact observed resourceVersion.
const workloadEvidenceFor = (data: PlatformSnapshot, inventory: Extract<WorkloadInventory, { status: 'observed' }>,
  clusterName: string | undefined, openEvidence: (e: EvidenceRef) => void) => (deployment: WorkloadDeployment) => {
  const name = `${deployment.namespace}/${deployment.name}`
  const claim = data.claims.find(item => item.kind === 'Observed Deployment' && item.name === name &&
    (data.clusters.find(cluster => cluster.id === item.targetCluster)?.name ?? item.targetCluster) === clusterName)
  const evidence = data.evidence.filter(item => (item.cluster === inventory.clusterId || item.cluster === clusterName) &&
    item.revision.split(';')[0] === `resourceVersion:${deployment.resourceVersion}`)
  return claim && <EvidenceLink id={claim.evidenceId} evidence={evidence} onSelect={openEvidence}/>
}

// Cluster resources from the same authorized read as the Resource Explorer; a missing inventory names its reason.
function ResourcesFor({ view }: { view: ResourceInventoryView }) {
  const state: Gap = view.loading ? 'loading' : view.stale ? 'stale' : view.denied ? 'withheld' : view.failed || view.unavailable ? 'unavailable' : 'not-reported'
  return <ClusterResources summary={view.live && resourceSummary(view.live.kinds)} observedAt={view.live?.observedAt} sample={view.sample} state={state}/>
}

function ClusterWorkloads({ cluster, data, workloads, openEvidence }: {
  cluster: Cluster; data: PlatformSnapshot; workloads: ReturnType<typeof useWorkloadInventory>; openEvidence: (e: EvidenceRef) => void
}) {
  const { inventory, liveInventory, loading } = workloads
  if (liveInventory) {
    return <KubernetesWorkloadInventory key={liveInventory.clusterId} clusterName={cluster.name} inventory={liveInventory}
      evidenceFor={workloadEvidenceFor(data, liveInventory, cluster.name, openEvidence)}/>
  }
  if (loading) return <section className="panel" role="status">
    <h2>Refreshing workload inventory</h2>
    <p>{`The workload inventory of ${cluster.name} appears again once the latest observation arrives.`}</p>
  </section>
  const unavailable = inventory?.status !== 'observed'
  return <section className="panel" role="status">
    <h2>{unavailable ? 'Workload inventory unavailable' : 'Workload inventory is stale'}</h2>
    <p>{unavailable
      ? `Live workload observations are unavailable for ${cluster.name}, so no workloads are shown.`
      : `The observation source is stale, so the live workload inventory for ${cluster.name} is not shown.`}</p>
  </section>
}

// A restricted session receives these values as 'Withheld' (an API value); the page says it plainly.
const shownValue = (value: string) => value === 'Withheld' ? 'Hidden' : value

function ClusterDetail({ cluster, data, generation, detailError, close, openEvidence, openShell, onSessionEnded, connectionActions, kubeconfigEnabled, preferLocalKubeconfig }: { cluster: Cluster; data: PlatformSnapshot; generation: number; detailError?: ConsoleDataError; close: () => void; openEvidence: (e: EvidenceRef) => void; openShell: (cluster: Cluster) => void; onSessionEnded: () => void; connectionActions: ReactNode; kubeconfigEnabled: boolean; preferLocalKubeconfig: boolean }) {
  const [selectedTab, setTab] = useState<ClusterTab>('Overview')
  const vmInventory = useClusterVirtualMachines(cluster, data)
  const workloads = useWorkloadInventory(data, generation, cluster, onSessionEnded)
  const resources = useResourceInventory(data, generation, cluster, onSessionEnded)
  // Unified Cluster Access: one tab for all Get Kubeconfig methods, offered where the Console issues kubeconfigs.
  const tabs: readonly ClusterTab[] = [...clusterTabs(workloads.available), ...(vmInventory ? ['Virtual Machines' as const] : []), ...(kubeconfigEnabled ? ['Access' as const] : [])]
  const tab = tabs.includes(selectedTab) ? selectedTab : 'Overview'
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [cluster.id])
  const isKubeconfigLab = Boolean(localKubeconfig && data.source === 'fixture' && cluster.id === kubeconfigClusterId)
  const clusterCapabilities = data.capabilities.filter((capability) => cluster.capabilities.includes(capability.id))
  const presentation = clusterPresentation(cluster, data)
  const clusterEvidence = data.evidence.filter((item) => item.cluster === cluster.name || item.cluster === cluster.id)
  const posture = clusterReadinessPresentation(cluster, data)
  const stale = !posture.current && data.source === 'bff'
  const lifecycleStatus = (state: Readiness) => stale ||
    (cluster.lifecycleEvidenceId && observedClusterReadiness(cluster, data) === 'Unknown') ? 'Unknown' : state
  return <>
    <button className="back-button" onClick={close}>← All clusters</button>
    <PageTitle headingRef={heading} eyebrow={cluster.role} title={cluster.name} description={`${cluster.profile} · ${cluster.provider} · ${cluster.region}`} action={!isKubeconfigLab && <div className="title-actions"><StatusBadge status={observedClusterReadiness(cluster, data)}/>{prototypesVisible() && <><button className="shell-button" onClick={() => openShell(cluster)}><Icon name="terminal"/>Open Shell</button><button className="secondary-button">Propose change</button></>}{connectionActions}{kubeconfigEnabled && <button type="button" className="secondary-button" onClick={() => { setTab('Access'); window.setTimeout(() => document.getElementById('cluster-tab-Access')?.focus()) }}>Get kubeconfig</button>}</div>}/>
    {isKubeconfigLab ? localKubeconfig && GetKubeconfig && <Suspense fallback={<p role="status">Loading kubeconfig…</p>}><GetKubeconfig config={localKubeconfig}/></Suspense> : <>
    <FreshnessWarning data={data} freshness={cluster.freshness}/>
    {cluster.lifecycleEvidenceId && <p className="cluster-list-summary">Lifecycle readiness is based on Cluster API availability. Kubernetes health is observed separately.</p>}
    {!cluster.lifecycleEvidenceId && hasUnverifiedManagementLifecycle(cluster, presentation.current) &&
      <p className="cluster-list-summary">Kubernetes evidence is current. Management lifecycle readiness requires a verified lifecycle observation.</p>}
    {detailError && <div className="data-warning" role="alert"><Icon name="clock"/><div><strong>Cluster detail is unavailable</strong><span>{detailError.message} · {detailError.code}. The last valid summary remains visible.</span></div></div>}
    <div className="contract-strip"><div><span>API version</span><strong title={cluster.contractVersion}>{shownValue(cluster.contractVersion)}</strong></div><div><span>Observed revision</span><strong title={cluster.revision}>{shownValue(cluster.revision)}</strong></div><div><span>Console support</span><StatusBadge status={cluster.compatibility}/></div></div>
    <div className="tabs" role="tablist" aria-label="Cluster detail" onKeyDown={(event) => {
      const index = tabs.indexOf(tab)
      const last = tabs.length - 1
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
        : event.key === 'ArrowRight' ? (index + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (index + last) % tabs.length : undefined
      if (next === undefined) return
      event.preventDefault()
      setTab(tabs[next])
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
    }}>
      {tabs.map((item) => <button key={item} id={`cluster-tab-${item.replace(' ', '-')}`} role="tab" aria-controls="cluster-tab-panel" aria-selected={tab === item} tabIndex={tab === item ? 0 : -1} className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>{item}</button>)}
    </div>
    <div id="cluster-tab-panel" role="tabpanel" aria-labelledby={`cluster-tab-${tab.replace(' ', '-')}`} tabIndex={0}>
    {tab === 'Overview' && <ClusterHealth clusterName={cluster.name} readiness={observedClusterReadiness(cluster, data)} readinessBadge={<StatusBadge status={observedClusterReadiness(cluster, data)}/>}
      readinessNote={`Kubernetes ${cluster.version} · ${presentation.label}`} health={workloadHealth({ ...workloads, live: workloads.liveInventory, restricted: restrictedProjection(cluster) })}
      resources={<ResourcesFor view={resources}/>}/>}
    {tab === 'Overview' && <section className="detail-grid"><article className="panel"><div className="panel-title"><div><span className="eyebrow">{posture.stale ? 'Last observed posture' : posture.label}</span><h2>Lifecycle posture</h2></div><span className="live-label">{posture.current && <span className="live-dot"/>}{posture.stale ? 'Last observed' : posture.current ? 'Observed' : posture.label}</span></div>{cluster.lifecycle.length === 0 ? <EmptyState title="Loading cluster details" description="The summary stays visible while the details load."/> : <div className="lifecycle">{cluster.lifecycle.map((step, index) => <div className="lifecycle-step" key={step.label}><div className={`step-dot ${lifecycleStatus(step.state).toLowerCase()}`}>{lifecycleStatus(step.state) === 'Ready' ? '✓' : index + 1}</div><div><strong>{step.label}</strong><p>{stale ? `Last observed: ${observedText(step.detail, false)}` : observedText(step.detail, posture.current)}</p></div><StatusBadge status={lifecycleStatus(step.state)}/></div>)}</div>}</article><article className="panel"><div className="panel-title"><div><span className="eyebrow">Evidence</span><h2>Readiness basis</h2></div><Icon name="evidence"/></div>{clusterEvidence.length === 0 ? <EmptyState title="No evidence yet" description="No evidence is available to you for this cluster, so readiness is not assumed."/> : clusterEvidence.map((item) => <button className="evidence-card" key={item.id} onClick={() => openEvidence(item)}><div><span>{item.type}</span><EvidenceOutcome item={item} fixture={data.source !== 'bff'}/></div><strong>{evidenceTitle(item)}</strong><p>{observedText(evidenceSummary(item), evidencePresentation(item, data.source !== 'bff').current)}</p><small>{item.revision} · {formatObservedAt(item.observedAt)}</small></button>)}</article></section>}
    {tab === 'Lifecycle' && <article className="panel wide-panel"><div className="panel-title"><div><span className="eyebrow">{stale ? 'Desired → last observed' : 'Desired → observed'}</span><h2>Lifecycle</h2></div></div><div className="timeline">{cluster.lifecycle.map((step) => <div key={step.label}><span className={`timeline-marker ${lifecycleStatus(step.state).toLowerCase()}`}/><h3>{step.label}</h3><p>{stale ? `Last observed: ${observedText(step.detail, false)}` : observedText(step.detail, posture.current)}</p><StatusBadge status={lifecycleStatus(step.state)}/></div>)}</div></article>}
    {tab === 'Capabilities' && (cluster.capabilityDetails ? <section className="table-panel">{cluster.capabilityDetails.map((capability) => <div className="table-row bff-capability-row" key={capability.id}><span><strong>{capability.name}</strong><small>{capability.id}</small></span><StatusBadge status={data.source === 'bff' && !capabilityPresentation(capability, cluster, data).current ? 'Unknown' : capability.readiness}/><EvidenceLink id={capability.evidenceId} evidence={data.evidence} onSelect={openEvidence}/></div>)}</section> : <CapabilityGrid capabilities={clusterCapabilities} data={data} openEvidence={openEvidence}/>)}
    {tab === 'Access' && <ClusterAccess key={cluster.id} clusterId={cluster.id} preferLocal={preferLocalKubeconfig}/>}
    {tab === 'Evidence' && (clusterEvidence.length === 0 ? <EmptyState title="No evidence yet" description="No evidence is available to you for this cluster."/> : <EvidenceList fixture={data.source !== 'bff'} evidence={clusterEvidence} onSelect={openEvidence}/>)}
    {tab === 'Workloads' && <ClusterWorkloads cluster={cluster} data={data} workloads={workloads} openEvidence={openEvidence}/>}
    {tab === 'Virtual Machines' && vmInventory && <VirtualMachineInventoryView key={cluster.id} showClusters={false}
      sources={[{ clusterId: cluster.id, clusterName: cluster.name, inventory: vmInventory, stale: cluster.freshness === 'Stale' }]}/>}
    {tab === 'Changes' && <article className="empty-state panel"><Icon name="code" size={32}/><h2>No pending changes</h2><p>Changes remain proposals until review, authorization, and execution are independently recorded.</p><button className="secondary-button">Propose change</button></article>}
    </div>
    </>}
  </>
}

function Workloads({ claims, data, generation, openEvidence, onSessionEnded }: {
  claims: WorkloadClaim[]; data: PlatformSnapshot; generation: number; openEvidence: (e: EvidenceRef) => void; onSessionEnded: () => void
}) {
  const { policy } = useDeploymentPolicy()
  const [clusterFilter, setClusterFilter] = useState('all')
  const selected = data.clusters.find(cluster => cluster.name === clusterFilter)
  const { inventory, liveInventory, remote: remoteId, loading: loadingInventory } =
    useWorkloadInventory(data, generation, clusterFilter === 'all' ? 'all' : selected, onSessionEnded)
  const namesById = new Map(data.clusters.map(cluster => [cluster.id, cluster.name]))
  const targetName = (claim: WorkloadClaim) => namesById.get(claim.targetCluster) ?? claim.targetCluster
  const hostingCluster = liveInventory && namesById.get(liveInventory.clusterId)
  const liveNames = new Set(liveInventory?.deployments.map(deployment => `${deployment.namespace}/${deployment.name}`))
  const matchesLiveInventory = (claim: WorkloadClaim) => claim.kind === 'Observed Deployment' &&
    targetName(claim) === hostingCluster && liveNames.has(claim.name)
  const clusterNames = [...new Set([...namesById.values(), ...claims.map(targetName)])].sort(clusterNameOrder.compare)
  const visibleClaims = claims.filter(claim =>
    (clusterFilter === 'all' || targetName(claim) === clusterFilter) && !matchesLiveInventory(claim))
  const workloadCount = visibleClaims.length + (liveInventory?.deployments.length ?? 0)

  return <>
    <PageTitle eyebrow="Applications" title="Workloads" description="Inspect observed workloads, their placement, readiness, and evidence."/>
    <ObservationWarning data={data}/>
    <div className="workload-toolbar workload-cluster-toolbar">
      <ScopeSelect label="Cluster" ariaLabel="Filter workloads by cluster" value={clusterFilter} onChange={setClusterFilter}
        all={{ value: 'all', label: 'All clusters' }} options={clusterNames.map(name => ({ value: name, label: name }))}/>
      <span className="workload-count" aria-live="polite">{workloadCount} {workloadCount === 1 ? 'workload shown' : 'workloads shown'}</span>
    </div>
    {clusterFilter === 'all' && <p className="workload-scope-note" role="note">Detailed live inventory is shown one cluster at a time. Select a cluster above or open the cluster&apos;s Workloads tab.</p>}
    {liveInventory && <KubernetesWorkloadInventory key={liveInventory.clusterId} clusterName={hostingCluster} inventory={liveInventory}
      evidenceFor={workloadEvidenceFor({ ...data, claims }, liveInventory, hostingCluster, openEvidence)}/>}
    {loadingInventory ? <p role="status">Loading live Pod inventory…</p>
      : !liveInventory && (remoteId || inventory || policy === 'observed-read-only') && <p role="status">Live Pod inventory is unavailable. Deployment placements are shown when their observations are available.</p>}
    {!loadingInventory && !liveInventory && visibleClaims.length === 0 && <EmptyState title={clusterFilter === 'all' ? 'No workloads observed' : `No workloads on ${clusterFilter}`} description={clusterFilter === 'all' ? 'Workloads appear when the configured source provides placement observations.' : 'No observed workload placements are available for this cluster yet.'}/>}
    {visibleClaims.length > 0 && <section className="claims-grid">{visibleClaims.map((claim) => {
      const observed = claim.kind === 'Observed Deployment'
      const cluster = data.clusters.find(item => item.id === claim.targetCluster || item.name === claim.targetCluster)
      const evidence = data.evidence.find(item => item.id === claim.evidenceId && (item.cluster === claim.targetCluster || item.cluster === cluster?.id || item.cluster === cluster?.name))
      const presentation = evidence && evidencePresentation({ ...evidence, freshness: conservativeVerdict(data.freshness, evidence.freshness) }, data.source !== 'bff')
      const replicas = observed ? evidence?.revision.match(/;replicas:([^;]+)/)?.[1] : undefined
      return <article className="claim-card" key={claim.id}>
        <div className="claim-head"><span className="claim-kind">{claim.kind}</span><StatusBadge status={data.source === 'bff' && !placementPresentation(claim, data).current ? 'Unknown' : claim.readiness}/></div>
        <h2>{claim.name}</h2><p>{claim.intent}</p>
        <div className="placement-flow"><div><span>Owner</span><strong>{claim.owner}</strong></div><Icon name="arrow"/><div><span>Placed on</span><strong>{claim.targetCluster}</strong></div></div>
        <div className={`cap-tags ${placementPresentation(claim, data).current && claim.readiness === 'Ready' ? 'current' : ''}`}>{claim.requiredCapabilities.map((item) => <span key={item}>{placementPresentation(claim, data).current && claim.readiness === 'Ready' && <Icon name="check" size={12}/>} {item}</span>)}</div>
        <div className="decision"><Icon name="shield"/><div><span>{observed ? (presentation?.current || data.source !== 'bff' ? 'Available / desired replicas' : presentation?.stale ? 'Last observed' : 'Observation unavailable - readiness Unknown') : 'Placement decision'}</span><strong>{observed ? (data.source !== 'bff' || presentation?.current || presentation?.stale ? replicas ?? 'Unknown' : 'Unknown') : claim.decision}</strong></div></div>
        <EvidenceLink id={claim.evidenceId} evidence={data.evidence} onSelect={openEvidence}/>
      </article>
    })}</section>}
  </>
}

const agentFitsCluster = (agent: AgentDefinition, cluster: Cluster, data: PlatformSnapshot) => clusterPresentation(cluster, data).current && agent.requiredCapabilities.every((capability) => cluster.capabilities.includes(capability)) && cluster.compatibility === 'Supported'

function AgentDeployWizard({ agent, data, close }: { agent: AgentDefinition; data: PlatformSnapshot; close: () => void }) {
  const workerClusters = data.clusters.filter((cluster) => cluster.role === 'Workload cluster')
  const recommended = workerClusters.find((cluster) => cluster.name === agent.recommendedCluster && agentFitsCluster(agent, cluster, data))
  const [step, setStep] = useState(0)
  const [targetId, setTargetId] = useState(recommended?.id ?? '')
  const [enabledTools, setEnabledTools] = useState<string[]>(agent.tools.filter((tool) => tool.authority === 'Read only').map((tool) => tool.id))
  const [confirmed, setConfirmed] = useState(false)
  const target = workerClusters.find((cluster) => cluster.id === targetId)
  const requiredNames = agent.requiredCapabilities.map((id) => data.capabilities.find((capability) => capability.id === id)?.name ?? id)
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  const claim = `apiVersion: agents.openkubes.io/v1alpha1\nkind: AgentDeploymentClaim\nmetadata:\n  name: ${agent.id.replace('agent-', '')}\n  namespace: openkubes-agents\nspec:\n  agentRef:\n    name: ${agent.id}\n    version: ${agent.version}\n    digest: ${agent.artifactDigest}\n  clusterRef: ${target?.name ?? '<required>'}\n  tools:\n${enabledTools.map((tool) => `    - ${tool}`).join('\n') || '    []'}\n  authority: read-only\n  expiresAt: ${expiresAt}`
  const steps = ['Target', 'Permissions', 'Review', 'Evidence']

  return <div className="agent-deploy-layer" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
    <section className="agent-deploy" role="dialog" aria-modal="true" aria-labelledby="deploy-agent-title">
      <header><div className="agent-deploy-title"><span className="agent-avatar"><Icon name="agents" size={24}/></span><div><span className="eyebrow">Agent Deployment Claim</span><h2 id="deploy-agent-title">Deploy {agent.name}</h2><p>{agent.version} · {agent.publisher} · {agent.artifactDigest}</p></div></div><span className="prototype-badge">Prototype · no-op</span><button className="icon-button" onClick={close} aria-label="Close agent deployment"><Icon name="x"/></button></header>
      <ol className="agent-steps">{steps.map((item, index) => <li className={index === step ? 'active' : index < step ? 'done' : ''} key={item}><span>{index < step ? '✓' : index + 1}</span><strong>{item}</strong></li>)}</ol>
      <div className="agent-deploy-body">
        {step === 0 && <><div className="deploy-section-title"><span className="eyebrow">Placement</span><h3>Choose a conformant Worker Cluster</h3><p>The Management Plane is intentionally excluded from agent placement.</p></div><div className="target-clusters">{workerClusters.map((cluster) => {
          const matching = agent.requiredCapabilities.filter((capability) => cluster.capabilities.includes(capability)).length
          const fit = agentFitsCluster(agent, cluster, data)
          return <label className={`${fit ? '' : 'disabled'} ${targetId === cluster.id ? 'selected' : ''}`} key={cluster.id}><input type="radio" name="target-cluster" value={cluster.id} checked={targetId === cluster.id} disabled={!fit} onChange={() => setTargetId(cluster.id)}/><span className="cluster-symbol small"><Icon name="cube" size={17}/></span><span><strong>{cluster.name}</strong><small>{cluster.profile} · {cluster.provider}</small></span><span className={`fit fit-${fit ? 'yes' : 'no'}`}>{fit ? '✓ Conformant' : `NO-GO · ${matching}/${agent.requiredCapabilities.length}`}<small>{fit ? `${matching}/${agent.requiredCapabilities.length} capabilities` : !clusterPresentation(cluster, data).current ? 'Observation unavailable · readiness Unknown' : cluster.compatibility === 'Read only' ? 'Read-only compatibility' : 'Missing prerequisites'}</small></span></label>
        })}</div><div className="required-capabilities"><span>Required capabilities</span>{requiredNames.map((name) => <strong key={name}><Icon name="check" size={12}/>{name}</strong>)}</div></>}
        {step === 1 && <><div className="deploy-section-title"><span className="eyebrow">Least authority</span><h3>Review tools and permissions</h3><p>Read-only tools are selected by default. Tools that can propose change require a separate authority path.</p></div><div className="agent-tools">{agent.tools.map((tool) => <label key={tool.id}><input type="checkbox" checked={enabledTools.includes(tool.id)} onChange={(event) => setEnabledTools((current) => event.target.checked ? [...current, tool.id] : current.filter((item) => item !== tool.id))}/><span className={`tool-authority ${tool.authority === 'Read only' ? 'read' : 'approval'}`}><Icon name={tool.authority === 'Read only' ? 'check' : 'shield'} size={15}/></span><span><strong>{tool.label}</strong><small>{tool.id}</small></span><em>{tool.authority}</em></label>)}</div><div className="permissions-note"><Icon name="shield"/><div><strong>Runtime boundary</strong><p>The Agent receives no cluster-admin role, raw kubeconfig, or secret value. Server-side Policy and Authority remain normative.</p></div></div></>}
        {step === 2 && <><div className="deploy-section-title"><span className="eyebrow">Exact artifact review</span><h3>Review the generated AgentDeploymentClaim</h3><p>Placement, artifact digest, tools, and authority are bound into one review artifact.</p></div><div className="agent-review-grid"><div><span>Agent</span><strong>{agent.name} · {agent.version}</strong></div><div><span>Target</span><strong>{target?.name}</strong></div><div><span>Tools</span><strong>{enabledTools.length} selected</strong></div><div><span>Resource profile</span><strong>{agent.resourceProfile}</strong></div></div><pre className="contract-preview agent-claim"><code>{claim}</code></pre><div className="no-go"><Icon name="shield"/><div><strong>NO-GO conditions</strong><p>Unsigned artifact, missing capability, incompatible Contract, expanded authority, stale Evidence, or changed payload digest prevents deployment.</p></div></div><label className="confirm-box agent-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)}/><span>I reviewed this exact AgentDeploymentClaim and its tool authority.</span></label></>}
        {step === 3 && <div className="agent-evidence-success"><span className="agent-success-icon"><Icon name="check" size={31}/></span><span className="eyebrow">Prototype Evidence</span><h3>Deployment journey validated</h3><p>No Agent, namespace, credential, workload, or backend resource was created. A production reconciliation would now expose correlated Conditions and Evidence.</p><dl><div><dt>Agent</dt><dd>{agent.name} · {agent.version}</dd></div><div><dt>Placement</dt><dd>{target?.name} / openkubes-agents</dd></div><div><dt>Authority</dt><dd>{enabledTools.join(', ') || 'none'}</dd></div><div><dt>Evidence</dt><dd>agent-deploy/{agent.id}/prototype-01</dd></div><div><dt>Outcome</dt><dd><StatusBadge status="Ready"/> Simulated only</dd></div></dl><button className="secondary-button" onClick={close}>Return to AI Agents</button></div>}
      </div>
      {step < 3 && <footer className="agent-deploy-actions"><button className="secondary-button" onClick={() => step === 0 ? close() : setStep(step - 1)}>{step === 0 ? 'Cancel' : 'Back'}</button><span><Icon name="shield" size={13}/>No live deployment</span><button className="primary-button" disabled={(step === 0 && !target) || (step === 2 && !confirmed)} onClick={() => setStep(step + 1)}>{step === 0 ? 'Review permissions' : step === 1 ? 'Generate claim' : 'Simulate deployment'}<Icon name="arrow" size={15}/></button></footer>}
    </section>
  </div>
}

function Agents({ data, openEvidence }: { data: PlatformSnapshot; openEvidence: (e: EvidenceRef) => void }) {
  const [category, setCategory] = useState<'All' | AgentDefinition['category']>('All')
  const [deployAgent, setDeployAgent] = useState<AgentDefinition>()
  const agents = category === 'All' ? data.agents : data.agents.filter((agent) => agent.category === category)
  const current = overviewPresentation(data).current
  const capabilityName = (id: string) => data.capabilities.find((capability) => capability.id === id)?.name ?? id
  return <>
    <PageTitle eyebrow="Agentic workloads" title="AI Agents" description="Discover verified Agents, inspect their authority, and place them on conformant Worker Clusters." action={<span className="agent-contract"><Icon name="shield" size={15}/><span><small>Agent Contract</small><strong>agents.openkubes.io/v1alpha1</strong></span></span>}/>
    <ObservationWarning data={data}/><section className="agent-metrics"><Metric label="Catalog" value={data.agents.length} note="Curated Agent definitions" tone="blue"/><Metric label="Verified artifacts" value={data.agents.filter((agent) => agent.verified).length} note="Signature and provenance visible" tone="green"/><OverviewMetric suppressed={!current} label="Deployments" value={data.agentDeployments.length} note="Across Worker Clusters" tone="orange"/></section>
    <div className="agent-filter"><span>Catalog</span>{(['All', 'Platform Operations', 'Developer Experience', 'Evidence & Governance'] as const).map((item) => <button className={category === item ? 'active' : ''} onClick={() => setCategory(item)} key={item}>{item}</button>)}</div>
    <section className="agent-grid">{agents.map((agent) => <article className="agent-card" key={agent.id}><div className="agent-card-head"><span className="agent-avatar"><Icon name="agents" size={21}/></span><span className={`publisher-badge ${agent.demoOnly ? 'demo' : agent.verified ? 'verified' : 'community'}`}><Icon name={agent.demoOnly ? 'clock' : agent.verified ? 'check' : 'clock'} size={11}/>{agent.demoOnly ? 'Demo Preview' : agent.verified ? 'Verified' : 'Community'}</span></div><span className="agent-category">{agent.category}</span><h2>{agent.name}</h2><p>{agent.description}</p><div className="agent-version"><span><small>Version</small><strong>{agent.version}</strong></span><span><small>Publisher</small><strong>{agent.publisher}</strong></span><span><small>Resources</small><strong>{agent.resourceProfile}</strong></span></div><div className="agent-requires"><span>Requires</span><div>{agent.requiredCapabilities.map((id) => <strong key={id}><Icon name="capabilities" size={11}/>{capabilityName(id)}</strong>)}</div></div><div className="agent-placement"><span><Icon name="cube" size={14}/>Recommended</span><strong>{agent.recommendedCluster}</strong></div><footer><span>{data.source === 'bff' || !current ? 'Catalog definition' : <>{agent.deployments} deployment{agent.deployments === 1 ? '' : 's'}</>}</span><button className="primary-button" disabled={!agent.verified || agent.demoOnly} onClick={() => setDeployAgent(agent)}>{agent.demoOnly ? 'Preview only' : agent.verified ? 'Deploy Agent' : 'Review required'}<Icon name="arrow" size={14}/></button></footer></article>)}</section>
    <section className="section-block"><div className="section-heading"><div><span className="eyebrow">Runtime instances</span><h2>Agent deployments</h2></div><span className={current ? 'count-badge' : 'observation-label'}>{current ? data.agentDeployments.length : 'Recorded deployments'}</span></div><div className="agent-deployments">{data.agentDeployments.map((deployment) => <article key={deployment.id}><span className="agent-avatar small"><Icon name="agents" size={17}/></span><span><strong>{deployment.name}</strong><small>{deployment.agentName} · {deployment.version}</small></span><span><small>Worker Cluster</small><strong>{deployment.cluster}</strong></span><span><small>Namespace</small><strong>{deployment.namespace}</strong></span><span><small>Authority</small><strong>{deployment.authority}</strong></span><StatusBadge status={current ? deployment.readiness : 'Unknown'}/><EvidenceLink id={deployment.evidenceId} evidence={data.evidence} onSelect={openEvidence}/></article>)}</div></section>
    {deployAgent && <AgentDeployWizard agent={deployAgent} data={data} close={() => setDeployAgent(undefined)}/>}
  </>
}

function CapabilityGrid({ capabilities, data, openEvidence }: { capabilities: Capability[]; data: PlatformSnapshot; openEvidence: (e: EvidenceRef) => void }) {
  const current = overviewPresentation(data).current
  return <section className="capability-grid">{capabilities.map((capability) => <article className="capability-card" key={capability.id}><div className="capability-head"><span className="capability-icon"><Icon name="capabilities"/></span><StatusBadge status={current ? capability.readiness : 'Unknown'}/></div><h2>{capability.name}</h2><p>{capability.description}</p><dl><div><dt>Implementation</dt><dd>{capability.implementation}</dd></div><div><dt>Contract</dt><dd>{capability.contractVersion}</dd></div><div><dt>Cluster coverage</dt><dd>{current ? `${capability.clusters} clusters` : 'Not available while observations are incomplete'}</dd></div></dl>{current && <div className="coverage"><span style={{ width: `${capability.coverage}%` }}/></div>}<footer><span>{current ? `${capability.coverage}% profile coverage` : 'Coverage unavailable'}</span><EvidenceLink id={capability.evidenceId} evidence={data.evidence} onSelect={openEvidence}/></footer></article>)}</section>
}

function Capabilities({ data, openEvidence }: { data: PlatformSnapshot; openEvidence: (e: EvidenceRef) => void }) {
  const demoPreview = previewContentEnabled() && data.source === 'bff' && data.capabilities.length === 0
  const capabilities = demoPreview ? platformFixture.capabilities : data.capabilities
  return <>
    <PageTitle eyebrow="Catalog" title="Capabilities" description="Platform capabilities and the clusters that provide them. Implementations stay replaceable and provider-neutral." action={demoPreview ? <span className="prototype-badge">Demo catalog</span> : undefined}/>
    <ObservationWarning data={data}/>{demoPreview && <aside className="capability-preview-note" role="note"><strong>Illustrative capability examples</strong><span>These seven entries are demo fixtures, not observations from ok-shared. Observed capability totals and cluster readiness remain unchanged.</span></aside>}
    {capabilities.length > 0
      ? <CapabilityGrid capabilities={capabilities} data={data} openEvidence={openEvidence}/>
      : <EmptyState title="No capabilities yet" description="No capabilities are reported yet, so none are shown as ready."/>}
  </>
}

function EvidenceList({ evidence, onSelect, fixture = false }: { evidence: EvidenceRef[]; onSelect: (e: EvidenceRef) => void; fixture?: boolean }) {
  return <section className="evidence-list">{evidence.map((item) => <button className="evidence-row" onClick={() => onSelect(item)} key={item.id}><span className={`evidence-type type-${item.type.toLowerCase()}`}><Icon name={item.type === 'Authorization' ? 'shield' : 'evidence'}/>{item.type}</span><span><strong>{evidenceTitle(item)}</strong><small>{item.cluster} · {item.contract}</small></span><EvidenceOutcome item={item} fixture={fixture}/><span className="revision">{item.revision}</span><span><strong>{formatObservedAt(item.observedAt)}</strong></span><Icon name="chevron"/></button>)}</section>
}

function Evidence({ data, openEvidence }: { data: PlatformSnapshot; openEvidence: (e: EvidenceRef) => void }) {
  const [filter, setFilter] = useState<'All' | EvidenceRef['type']>('All')
  const items = filter === 'All' ? data.evidence : data.evidence.filter((item) => item.type === filter)
  return <><PageTitle eyebrow="Audit" title="Evidence & Audit" description="Observations, recorded outcomes and access decisions, each with its source and time."/>
    <ObservationWarning data={data}/>
    {prototypesVisible() && <section className="framework-preview" aria-labelledby="framework-preview-title">
      <div className="framework-preview-heading"><div><span className="eyebrow">Roadmap preview</span><h2 id="framework-preview-title">Framework views</h2></div><span>Scope in definition</span></div>
      <div className="framework-preview-grid">
        <article className="framework-preview-card">
          <div className="framework-preview-card-head"><span className="framework-preview-icon"><Icon name="shield"/></span><span className="planned-badge">Planned</span></div>
          <h3>DORA Evidence View</h3>
          <p>A planned view for evidence across ICT assets and functions, incidents and resilience tests, and ICT third-party services.</p>
          <div className="framework-preview-topics"><span>ICT assets & functions</span><span>Incidents & tests</span><span>Third-party services</span></div>
          <small>Preview only · No DORA assessment is available yet.</small>
        </article>
        <article className="framework-preview-card">
          <div className="framework-preview-card-head"><span className="framework-preview-icon"><Icon name="shield"/></span><span className="planned-badge">Planned</span></div>
          <h3>KRITIS Evidence View</h3>
          <p>A planned view for operator and sector-specific evidence mapping, findings, and supporting records.</p>
          <div className="framework-preview-topics"><span>Operator profile</span><span>Sector mapping</span><span>Findings & evidence</span></div>
          <small>Preview only · No KRITIS assessment is available yet.</small>
        </article>
      </div>
    </section>}
    <div className="evidence-explainer"><div><span className="legend observation"/><strong>Observation</strong><small>Freshness-bound observation</small></div><div><span className="legend transition"/><strong>Transition</strong><small>Immutable historical outcome</small></div><div><span className="legend authorization"/><strong>Authorization</strong><small>Explicit authority decision</small></div></div><div className="filter-bar">{(['All', 'Observation', 'Transition', 'Authorization'] as const).map((item) => <button className={`filter-chip ${filter === item ? 'active' : ''}`} onClick={() => setFilter(item)} key={item}>{item}</button>)}</div><EvidenceList fixture={data.source !== 'bff'} evidence={items} onSelect={openEvidence}/></>
}

const registrationSteps = ['Connect', 'Discover', 'Scope', 'Review', 'Authorize', 'Evidence'] as const

function LifecycleUnavailable() {
  const { policy } = useDeploymentPolicy()
  return <section className="panel lifecycle-unavailable" role="note" aria-label="Cluster lifecycle not available">
    <span className="eyebrow">Not available in this installation</span>
    <h2>Registering clusters is not part of this installation</h2>
    <p>{import.meta.env.MODE === 'okai-fixture' && policy === 'okai-functional-local-development' ? 'Ask OKAI uses a local model and synthetic fixtures. Cluster access is disabled.' : policy === 'fixture-read-only' ? 'This installation runs under the fixture-read-only deployment policy. It shows simulated fixture data and cannot create, register, or contact any cluster; the server refuses such requests.' : policy === 'observed-read-only' ? 'This Console shows read-only observations from its configured source. Cluster lifecycle actions are disabled.' : 'The deployment policy of this installation could not be confirmed, so cluster lifecycle actions stay unavailable.'}</p>
  </section>
}

function LifecycleRegistrationDraft({ prototype = false }: { prototype?: boolean }) {
  const [step, setStep] = useState(0)
  const [name, setName] = useState('external-production-eu')
  const [externalEngine, setExternalEngine] = useState('Generic Kubernetes')
  const isNvkeRegistration = externalEngine === 'NVIDIA Kubernetes Engine (NVKE)'
  const [environment, setEnvironment] = useState<ExternalClusterRegistrationDraft['environment']>('Production')
  const [connection, setConnection] = useState<ExternalClusterConnection>('Agent')
  const [managementMode, setManagementMode] = useState<ExternalClusterManagementMode>('ObserveOnly')
  const [confirmed, setConfirmed] = useState(false)
  const draft: ExternalClusterRegistrationDraft = {
    apiVersion: 'clusters.openkubes.io/v1alpha1',
    kind: 'ExternalClusterRegistration',
    clusterName: name || 'external-cluster-name',
    environment,
    ownership: 'External',
    connection,
    managementMode,
  }
  const managementModeLabel = managementMode === 'ObserveOnly' ? 'Observe only' : managementMode === 'ManagedOperations' ? 'Managed operations' : 'Full adoption'
  const contract = `apiVersion: ${draft.apiVersion}\nkind: ${draft.kind}\nmetadata:\n  name: ${draft.clusterName}\nspec:\n  ownership: ${draft.ownership}\n  environment: ${draft.environment}\n  connection:\n    type: ${draft.connection}\n    direction: ${draft.connection === 'Agent' ? 'Outbound' : 'Federated'}\n  managementMode: ${draft.managementMode}\n  identity:\n    joinKey: ${draft.clusterName}${isNvkeRegistration ? '\n  externalManagementEngine: nvidia-nvke # demo-only extension, not a normative API field' : ''}`
  const next = () => setStep((current) => Math.min(current + 1, registrationSteps.length - 1))
  const reset = () => { setStep(0); setConfirmed(false); setManagementMode('ObserveOnly') }
  return <>
    <PageTitle eyebrow="External fleet" title={prototype ? 'Register Existing Cluster' : 'Lifecycle Registration Draft'} description="Discover an existing Kubernetes cluster without silently taking lifecycle ownership." action={<span className="prototype-badge">Prototype · no connection</span>}/>
    <ol className="stepper registration-stepper">{registrationSteps.map((item, index) => <li className={index === step ? 'active' : index < step ? 'done' : ''} key={item}><span>{index < step ? '✓' : index + 1}</span><strong>{item}</strong></li>)}</ol>
    <div className="create-layout registration-layout">
      <section className="panel create-main registration-main">
        {step === 0 && <>
          <div className="panel-title"><div><span className="eyebrow">Step 1 · Connection intent</span><h2>Identify the existing cluster</h2></div><span className="ownership-badge">External ownership</span></div>
          <div className="form-grid"><label><span>Cluster identity</span><input value={name} onChange={(event) => setName(event.target.value)}/><small>Stable DNS-compatible join key from ADR-013</small></label><label><span>Environment</span><select value={environment} onChange={(event) => setEnvironment(event.target.value as ExternalClusterRegistrationDraft['environment'])}><option>Development</option><option>Staging</option><option>Production</option></select><small>Used for Policy and Evidence context</small></label><label><span>External management engine</span><select aria-label="External management engine" value={externalEngine} onChange={(event) => setExternalEngine(event.target.value)}><option>Generic Kubernetes</option><option>NVIDIA Kubernetes Engine (NVKE)</option></select><small>Demo metadata only · does not connect to the engine</small></label></div>
          {isNvkeRegistration && <div className="prototype-warning"><strong>NVKE-managed cluster · simulated registration.</strong> NVIDIA retains lifecycle ownership. OpenKubes defaults to observe-only; this preview does not contact NVKE or verify GPU capabilities.</div>}
          <fieldset className="connection-fieldset"><legend>Connection method</legend><div className="connection-options">
            <label className={connection === 'Agent' ? 'selected' : ''}><input type="radio" name="connection" checked={connection === 'Agent'} onChange={() => setConnection('Agent')}/><span className="connection-icon"><Icon name="register"/></span><span><strong>Outbound Connector</strong><small>Recommended · mTLS · no inbound firewall rule</small></span><em>Recommended</em></label>
            <label className={connection === 'OIDC' ? 'selected' : ''}><input type="radio" name="connection" checked={connection === 'OIDC'} onChange={() => setConnection('OIDC')}/><span className="connection-icon"><Icon name="shield"/></span><span><strong>OIDC Federation</strong><small>Short-lived identity through an existing trust provider</small></span><em>Advanced</em></label>
            <label className="disabled"><input type="radio" name="connection" disabled/><span className="connection-icon"><Icon name="code"/></span><span><strong>Upload kubeconfig</strong><small>Long-lived credentials are not accepted in the browser</small></span><em>Unavailable</em></label>
          </div></fieldset>
        </>}
        {step === 1 && <>
          <div className="panel-title"><div><span className="eyebrow">Step 2 · Read-only discovery</span><h2>Review discovered cluster facts</h2></div><span className="fixture-label">Simulated fixture</span></div>
          <div className="discovery-hero"><span className="cluster-symbol"><Icon name="cube" size={21}/></span><div><strong>{name}</strong><small>{isNvkeRegistration ? 'NVKE-managed Kubernetes cluster · simulated' : 'Existing upstream Kubernetes cluster'}</small></div><StatusBadge status="Ready"/></div>
          <div className="discovery-grid"><div><span>Kubernetes</span><strong>v1.31.8</strong><small>Supported presentation</small></div><div><span>Nodes</span><strong>5</strong><small>3 control plane · 2 worker</small></div><div><span>Distribution</span><strong>{isNvkeRegistration ? 'NVKE-managed' : 'Upstream'}</strong><small>{isNvkeRegistration ? 'Unverified demo metadata' : 'Provider neutral'}</small></div><div><span>Endpoint</span><strong>Reachable</strong><small>Read-only probe</small></div></div>
          <div className="capability-assessment"><div className="panel-title"><div><span className="eyebrow">Capability assessment</span><h3>Observed, not installed</h3></div></div><div><span><Icon name="check"/>StorageClass API</span><strong>Observed</strong></div><div><span><Icon name="check"/>Ingress API</span><strong>Observed</strong></div><div><span><Icon name="clock"/>OpenKubes Evidence</span><strong>Not enrolled</strong></div></div>
          <div className="prototype-warning"><strong>No cluster was contacted.</strong> Discovery values are deterministic prototype fixtures and do not establish readiness.</div>
        </>}
        {step === 2 && <>
          <div className="panel-title"><div><span className="eyebrow">Step 3 · Least authority</span><h2>Choose the management scope</h2></div></div>
          <p className="section-intro">Registration does not transfer lifecycle ownership. Additional authority must be explicit, reviewable, and revocable.</p>
          <div className="scope-options">
            <label className={managementMode === 'ObserveOnly' ? 'selected' : ''}><input type="radio" name="management-mode" checked={managementMode === 'ObserveOnly'} onChange={() => setManagementMode('ObserveOnly')}/><span className="scope-icon read"><Icon name="evidence"/></span><span><strong>Observe only</strong><small>Inventory, Conditions, Capabilities, and redaction-safe Evidence</small></span><em>Recommended</em></label>
            <label className={managementMode === 'ManagedOperations' ? 'selected' : ''}><input type="radio" name="management-mode" checked={managementMode === 'ManagedOperations'} onChange={() => setManagementMode('ManagedOperations')}/><span className="scope-icon approval"><Icon name="shield"/></span><span><strong>Managed operations</strong><small>Approved Day-2 operations through Review → Authorization → Execution</small></span><em>Explicit grants</em></label>
            <label className="disabled"><input type="radio" name="management-mode" disabled/><span className="scope-icon blocked"><Icon name="x"/></span><span><strong>Full adoption</strong><small>Requires a separate lifecycle ownership and migration Contract</small></span><em>NO-GO</em></label>
          </div>
          <div className="permissions-note"><Icon name="shield"/><div><strong>Credential boundary</strong><p>No raw kubeconfig, cluster-admin role, or secret value enters the browser. Connection identity remains short-lived and independently revocable.</p></div></div>
        </>}
        {step === 3 && <>
          <div className="panel-title"><div><span className="eyebrow">Step 4 · Exact artifact review</span><h2>Review ExternalClusterRegistration</h2></div><span className="digest">sha256:register…31d8</span></div>
          <div className="review-summary"><div><span>Cluster</span><strong>{name}</strong></div><div><span>Ownership</span><strong>External</strong></div><div><span>Management</span><strong>{managementModeLabel}</strong></div></div>
          <pre className="contract-preview registration-contract"><code>{contract}</code></pre>
          <div className="no-go"><Icon name="shield"/><div><strong>NO-GO checks</strong><p>Unknown identity, unsupported Kubernetes version, stale discovery, expanded authority, changed payload digest, or missing server-side Policy prevents registration.</p></div></div>
        </>}
        {step === 4 && <>
          <div className="authority-card"><div className="authority-icon"><Icon name="shield" size={32}/></div><span className="eyebrow">Step 5 · Authority boundary</span><h2>Authorize this exact registration artifact</h2><p>A production Console would bind a single-use grant to the reviewed payload digest. Registration writes only to the OpenKubes management plane and does not mutate the external cluster.</p><dl><div><dt>Operation</dt><dd>RegisterExternalCluster</dd></div><div><dt>Payload digest</dt><dd>sha256:register…31d8</dd></div><div><dt>Initial authority</dt><dd>{managementModeLabel}</dd></div></dl><label className="confirm-box"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)}/><span>I reviewed this exact ExternalClusterRegistration and its authority scope.</span></label><div className="prototype-warning"><strong>No request will be sent.</strong> This prototype creates no credential, connector, Secret, ProviderConfig, or backend resource.</div></div>
        </>}
        {step === 5 && <>
          <div className="success-state registration-success"><span><Icon name="check" size={32}/></span><div className="eyebrow">Step 6 · Prototype Evidence</div><h2>Registration journey validated</h2><p>The external cluster remains externally owned. A production reconciliation would now expose current Conditions and correlated Evidence without inventing readiness.</p><div className="mock-receipt"><div><span>Cluster</span><strong>{name}</strong></div><div><span>Ownership</span><strong>External · unchanged</strong></div><div><span>Management</span><strong>{managementModeLabel}</strong></div><div><span>Correlation</span><strong>register/{name}/prototype-01</strong></div><div><span>Result</span><strong>Simulated only · no resource created</strong></div></div></div>
        </>}
        <footer className="form-actions"><button className="secondary-button" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</button>{step < 5 ? <button className="primary-button" disabled={(step === 0 && !name.trim()) || (step === 4 && !confirmed)} onClick={next}>{step === 0 ? 'Run safe discovery' : step === 1 ? 'Review management scope' : step === 2 ? 'Generate registration' : step === 3 ? 'Continue to authorization' : 'Authorize prototype'}<Icon name="arrow"/></button> : <button className="primary-button" onClick={reset}>Register another cluster</button>}</footer>
      </section>
      <aside className="panel guardrail-panel registration-guardrails"><span className="eyebrow">External cluster contract</span><h2>Ownership stays explicit</h2><ul><li><Icon name="check"/>Registration is not lifecycle adoption.</li><li><Icon name="check"/>Observe-only is the safe default.</li><li><Icon name="check"/>No browser kubeconfig upload.</li><li><Icon name="check"/>Authority remains revocable.</li><li><Icon name="check"/>Discovery never implies readiness.</li></ul><div className="contract-meta"><span>Presentation mapping</span><strong>console.openkubes.io/v0alpha1</strong><span>Candidate registration shape</span><strong>clusters.openkubes.io/v1alpha1</strong><span>Normative registration basis</span><strong>ADR-Platform-013</strong></div></aside>
    </div>
  </>
}

type ShellEntry = {
  kind: 'system' | 'command' | 'output' | 'blocked' | 'ai' | 'proposal'
  content: string
  generation?: number
  observedAt?: string
  historical?: boolean
}

const MUTATING_COMMAND = /\b(apply|create|delete|edit|patch|replace|scale|cordon|drain|uncordon|exec|rollout\s+restart|set\s+image)\b/i

function simulatedShellResponse(command: string, cluster: Cluster, source: PlatformSnapshot['source'], presentation?: ReturnType<typeof observationPresentation>): ShellEntry[] {
  const readiness = presentation && !presentation.current ? `Unknown (last observed ${cluster.readiness})` : `${cluster.readiness}${presentation ? ` (${presentation.label})` : ''}`
  const normalized = command.trim().toLowerCase()
  if (MUTATING_COMMAND.test(normalized)) {
    return [{ kind: 'blocked', content: 'BLOCKED · This read-only prototype cannot invoke a mutating operation. A production request would enter Review → Authorization → Execution.' }]
  }
  if (normalized.includes('why') || normalized.includes('explain') || normalized.includes('pending')) {
    const pending = cluster.lifecycle.filter((item) => item.state !== 'Ready')
    const explanation = cluster.lifecycle.length === 0
      ? `This shell session holds readiness ${readiness} for ${cluster.name}. This shell session holds no lifecycle detail for ${cluster.name}.`
      : pending.length > 0
      ? `This shell session holds readiness ${readiness} for ${cluster.name}.\n${pending.map((item) => `${item.label}: ${item.state} — ${item.detail}`).join('\n')}`
      : cluster.readiness === 'Ready'
        ? `This shell session holds readiness ${readiness} and ${cluster.lifecycle.length} lifecycle stage(s), all reporting Ready.`
        : `This shell session holds readiness ${readiness} for ${cluster.name}. Its ${cluster.lifecycle.length} lifecycle stage(s) all report Ready; stages do not establish overall readiness.`
    return [
      { kind: 'ai', content: explanation },
      { kind: 'proposal', content: `Suggested read-only command · kubectl get clusterconditions -o wide` },
    ]
  }
  if (normalized === 'help') {
    return [{ kind: 'output', content: 'Allowed examples:\n  kubectl get clusterconditions -o wide\n  ok evidence explain\n  why is this cluster pending?' }]
  }
  if (normalized.includes('get nodes')) {
    return [{ kind: 'blocked', content: 'UNAVAILABLE · Node listings are not available from the observed-state contract.' }]
  }
  if (normalized.includes('get namespaces')) {
    return [{ kind: 'blocked', content: 'UNAVAILABLE · Namespace listings are not available from the observed-state contract.' }]
  }
  if (normalized.includes('clusterconditions')) {
    if (cluster.lifecycle.length === 0) {
      return [{ kind: 'blocked', content: `UNAVAILABLE · This shell session holds no lifecycle detail for ${cluster.name}.` }]
    }
    return [{ kind: 'output', content: `This shell session holds the following lifecycle snapshot${presentation ? ` (${readiness})` : ''}:\n` + cluster.lifecycle.map((item) => `${item.label.padEnd(18)} ${item.state.padEnd(8)} ${item.detail}`).join('\n') }]
  }
  if (normalized.includes('evidence')) {
    if (cluster.lifecycleEvidenceId) return [{ kind: 'output', content: [
      `LIFECYCLE EVIDENCE     ${cluster.lifecycleEvidenceId}`,
      `LIFECYCLE READINESS    ${readiness}`,
      `KUBERNETES EVIDENCE    ${cluster.evidenceId}`,
    ].join('\n') }]
    return [{ kind: 'output', content: `This shell session holds the following evidence snapshot:\nEVIDENCE     ${cluster.evidenceId}\nCONTRACT     ${cluster.contractVersion}\nREVISION     ${cluster.revision}\nREADINESS    ${readiness}\nSOURCE       ${source ?? 'unspecified'}` }]
  }
  return [{ kind: 'blocked', content: 'UNKNOWN · This command is not in the prototype read-only allowlist. Type “help” to see supported diagnostics.' }]
}

function ClusterShell({ cluster, source, presentation, generation = 0, observedAt, close }: { cluster: Cluster; source: PlatformSnapshot['source']; presentation?: ReturnType<typeof observationPresentation>; generation?: number; observedAt?: string; close: () => void }) {
  const [previous, setPrevious] = useState({ generation, current: presentation?.current })
  const [namespace, setNamespace] = useState('all namespaces')
  const [command, setCommand] = useState('')
  const [entries, setEntries] = useState<ShellEntry[]>([
    { kind: 'system', content: `Read-only prototype session established for ${cluster.name}. No credential, kubeconfig, WebSocket, or backend connection was created.` },
  ])

  if (generation !== previous.generation || presentation?.current !== previous.current) {
    setPrevious({ generation, current: presentation?.current })
    setEntries(items => items.map(item => item.generation !== undefined &&
      (item.generation < generation || !presentation?.current) ? { ...item, historical: true } : item))
  }

  const run = (value = command) => {
    const nextCommand = value.trim()
    if (!nextCommand) return
    if (nextCommand === 'clear') {
      setEntries([])
      setCommand('')
      return
    }
    setEntries((current) => [...current, { kind: 'command', content: nextCommand }, ...simulatedShellResponse(nextCommand, cluster, source, presentation).map(item => ({ ...item, generation, observedAt, historical: false }))])
    setCommand('')
  }

  return <div className="shell-layer" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
    <section className="cluster-shell" role="dialog" aria-modal="true" aria-labelledby="shell-title">
      <header className="shell-header">
        <div className="shell-identity"><span className="shell-logo"><Icon name="terminal" size={22}/></span><div><span className="eyebrow">Cluster diagnostic session</span><h2 id="shell-title">Shell · {cluster.name}</h2></div></div>
        <div className="shell-session"><span className="session-dot"/><span><small>Read-only prototype</small><strong>14:37 remaining</strong></span></div>
        <button className="shell-close" onClick={close} aria-label="Close cluster shell"><Icon name="x"/></button>
      </header>
      <div className="shell-context">
        <div><span>Cluster</span><strong><Icon name={cluster.role === 'Management plane' ? 'shield' : 'cube'} size={14}/>{cluster.name}</strong></div>
        <label><span>Namespace</span><select aria-label="Shell namespace" value={namespace} onChange={(event) => setNamespace(event.target.value)}><option>all namespaces</option></select></label>
        <div><span>Authority</span><strong>diagnostics.read</strong></div>
        <div><span>Session evidence</span><strong>shell/{cluster.name}/demo-01</strong></div>
      </div>
      {cluster.role === 'Management plane' && <div className="management-warning"><Icon name="shield"/><strong>Management Plane guardrail</strong><span>This session has the strictest diagnostic-only policy. Mutations and interactive exec are unavailable.</span></div>}
      <div className="shell-toolbar"><span>Try a safe diagnostic</span><div>{['kubectl get clusterconditions -o wide', 'ok evidence explain'].map((item) => <button key={item} onClick={() => run(item)}>{item}</button>)}</div></div>
      <div className="terminal-output" role="log" aria-live="polite">
        {entries.map((entry, index) => <div className={`terminal-entry terminal-${entry.kind}`} key={`${entry.kind}-${index}`}>
          {entry.kind === 'command' && <span className="terminal-prompt">{cluster.name}<i>:</i>{namespace === 'all namespaces' ? '*' : namespace}<b>$</b></span>}
          {entry.kind === 'ai' && <span className="entry-label"><Icon name="spark" size={14}/>AI explanation</span>}
          {entry.kind === 'proposal' && <span className="entry-label"><Icon name="shield" size={14}/>Reviewable proposal</span>}
          {entry.kind === 'blocked' && <span className="entry-label"><Icon name="x" size={14}/>Guardrail</span>}
          {entry.kind === 'system' && <span className="entry-label"><Icon name="check" size={14}/>Session boundary</span>}
          {entry.historical && <small>Earlier output, based on data observed at {entry.observedAt && formatObservedAt(entry.observedAt)}</small>}
          <pre>{observedText(entry.content, !entry.historical)}</pre>
          {entry.kind === 'proposal' && <button onClick={() => run('kubectl get clusterconditions -o wide')}>Run proposed read-only command <Icon name="arrow" size={14}/></button>}
        </div>)}
      </div>
      <form className="terminal-command" onSubmit={(event) => { event.preventDefault(); run() }}>
        <label className="sr-only" htmlFor="cluster-shell-command">Command or question</label>
        <span><strong>{cluster.name}</strong>:{namespace === 'all namespaces' ? '*' : namespace}$</span>
        <input id="cluster-shell-command" autoFocus value={command} onChange={(event) => setCommand(event.target.value)} placeholder="Type a read-only command or ask why…" autoComplete="off"/>
        <button type="submit">Run <Icon name="arrow" size={15}/></button>
      </form>
      <footer className="shell-footer"><span><Icon name="shield" size={13}/>No live connection · no credentials · no mutation</span><span>Commands and explanations would be evidence-correlated in production.</span></footer>
    </section>
  </div>
}

function EvidenceDrawer({ item, close, fixture, observedStale = false }: { item: EvidenceRef; close: () => void; fixture: boolean; observedStale?: boolean }) {
  const firstAction = useRef<HTMLButtonElement>(null)
  const lastAction = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    firstAction.current?.focus()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])
  const staleReason = Date.parse(item.observedAt) > Date.now() + 60_000
    ? 'dated in the future (clock fault)'
    : 'older than the freshness window'
  const presentation = evidencePresentation(item, fixture)
  const durability = presentation.stale || observedStale
    ? `${item.immutable ? 'Immutable receipt · ' : ''}Stale observation: ${staleReason}`
    : item.immutable ? presentation.label : presentation.current ? 'Current, freshness-bound observation' : presentation.label
  return <div className="drawer-layer" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}><aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="evidence-title" onKeyDown={(event) => {
    if (event.key !== 'Tab') return
    const edge = event.shiftKey ? firstAction.current : lastAction.current
    if (event.target !== edge) return
    event.preventDefault()
    const target = event.shiftKey ? lastAction.current : firstAction.current
    target?.focus()
  }}><header><div><span className="eyebrow">{item.type}</span><h2 id="evidence-title">{evidenceTitle(item)}</h2></div><button ref={firstAction} className="icon-button" onClick={close} aria-label="Close evidence"><Icon name="x"/></button></header><EvidenceOutcome item={item} fixture={fixture}/><p className="drawer-summary">{observedText(evidenceSummary(item), presentation.current)}</p><dl className="evidence-details"><div><dt>Cluster</dt><dd>{item.cluster}</dd></div><div><dt>API version</dt><dd>{item.contract}</dd></div><div><dt>Revision / digest</dt><dd>{item.revision}</dd></div><div><dt>Source</dt><dd>{item.source}</dd></div><div><dt>Observed at</dt><dd>{formatObservedAt(item.observedAt)}</dd></div><div><dt>Durability</dt><dd>{durability}</dd></div></dl><div className="provenance-box"><Icon name="shield"/><div><strong>Provenance visible</strong><p>{fixture ? 'This evidence is from a recorded fixture.' : 'This evidence comes from the Console server, with sensitive values removed.'}</p></div></div><button ref={lastAction} className="secondary-button full-button" onClick={close}>Close</button></aside></div>
}

export default function App({ auth = consoleAuth }: { auth?: ConsoleAuthClient }) {
  const branding = useBranding()
  const terms = useBrandTerms()
  const policy = useDeploymentPolicy()
  const demoAuthentication = fixtureOkaiUi && auth.mode === 'oidc'
  const liveKindFixture = demoAuthentication && import.meta.env.VITE_OKAI_WP06_FIXTURE === 'true'
    && policy.policy === 'fixture-read-only'
  const [session, setSession] = useState<PrototypeSession>()
  // Where enrollment exists, register entries appear only for sessions the server authorizes to register; builds
  // without enrollment keep the lifecycle preview entry.
  const canRegisterEnrollment = useCanRegister(Boolean(session) && policy.enrollmentAvailable === true, session ? `${session.method}:${session.identity}` : undefined)
  const canRegister = policy.enrollmentAvailable ? canRegisterEnrollment : policy.clusterLifecycleAvailable
  const [pilotSession, setPilotSession] = useState<PrototypeSession>()
  const [settingsRevision, setSettingsRevision] = useState(0)
  const product = productUi && Boolean(ObservedAsk && policy.observedOkai && session && !session.exceptionalMethod)
  const livePilot = liveOkaiUi && policy.liveWorkloadPilot === true && session?.method === 'oidc'
  // An OIDC session is a fixture identity only in the explicit fixture build under a fixture policy.
  const fixtureIdentity = demoAuthentication
    && (policy.policy === 'fixture-read-only' || policy.policy === 'okai-functional-local-development')
  const askOkaiAvailable = AskOkai && (fixtureIdentity || (livePilot && pilotSession === session))
  useEffect(() => {
    if ((!livePilot && !product) || !session) return
    setPilotSession(undefined)
    const controller = new AbortController()
    void fetch('/api/console/v0/investigations/scenarios', {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
    }).then(async (response) => response.ok ? response.json() : null).then((body) => {
      if (!controller.signal.aborted && body?.kind === 'InvestigationScenarioList'
        && Array.isArray(body.data?.scenarios)
        && body.data.scenarios.some((scenario: { evidenceMode?: unknown }) => product ? ['observed', 'sample'].includes(String(scenario?.evidenceMode)) : scenario?.evidenceMode === 'live')) {
        setPilotSession(session)
      }
    }).catch(() => {})
    return () => controller.abort()
  }, [livePilot, session, product, settingsRevision])
  const [authStatus, setAuthStatus] = useState<'checking' | 'ready'>(auth.mode === 'prototype' ? 'ready' : 'checking')
  const [authError, setAuthError] = useState<string>()
  const [authAttempt, setAuthAttempt] = useState(0)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string>()
  const [page, setPage] = useState<Page>(pageFromHash)
  const [selectedCluster, setSelectedCluster] = useState<Cluster>()
  const [clusterRoute, setClusterRoute] = useState(clusterIdFromHash)
  const ownClusterHash = useRef<string | undefined>(undefined)
  const [clusterList, setClusterList] = useState(initialClusterList)
  const [returnToClusterId, setReturnToClusterId] = useState<string>()
  const [shellCluster, setShellCluster] = useState<Cluster>()
  const [selectedEvidence, setSelectedEvidence] = useState<EvidenceRef>()
  const [menuOpen, setMenuOpen] = useState(false)
  // Desktop only: the narrow layout keeps its slide-in navigation. The preference (a single flag, nothing else) persists
  // in this browser; blocked storage simply means expanded.
  const [navCollapsed, setNavCollapsed] = useState(readNavCollapsed)
  const toggleNav = () => setNavCollapsed(value => { writeNavCollapsed(!value); return !value })
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE)

  useEffect(() => {
    if (auth.mode === 'prototype') return
    let active = true
    setAuthStatus('checking')
    setAuthError(undefined)
    auth.restoreSession()
      .then((restored) => { if (active) setSession(restored ?? undefined) })
      .catch((error: unknown) => {
        if (active) setAuthError(error instanceof ConsoleAuthError ? error.message : 'The authentication service is unavailable.')
      })
      .finally(() => { if (active) setAuthStatus('ready') })
    return () => { active = false }
  }, [auth, authAttempt])

  // Investigation history never outlives the session it belongs to: sign-out, session end, replacement or a new identity.
  useEffect(() => { clearInvestigationHistory() }, [session])

  const signOut = async () => {
    setSigningOut(true)
    setSignOutError(undefined)
    try {
      await auth.logout({ endIdentityProviderSession: session?.method === 'oidc' })
      setSelectedCluster(undefined); setClusterRoute(undefined)
      setClusterList(initialClusterList)
      setReturnToClusterId(undefined)
      setSelectedEvidence(undefined)
      setShellCluster(undefined)
      setSession(undefined)
      setAppearance(DEFAULT_APPEARANCE)
      window.location.hash = '#/overview'
    } catch (error) {
      setSignOutError(error instanceof ConsoleAuthError ? error.message : 'Sign-out could not be completed safely.')
    } finally {
      setSigningOut(false)
    }
  }

  const endSession = useCallback(() => {
    setSelectedCluster(undefined); setClusterRoute(undefined); setSelectedEvidence(undefined); setShellCluster(undefined)
    setClusterList(initialClusterList); setReturnToClusterId(undefined)
    setAppearance(DEFAULT_APPEARANCE)
    setSession(undefined); setAuthError(demoAuthentication ? undefined : 'Your session ended. Sign in again.')
  }, [demoAuthentication])
  const checkDemoSession = useCallback(() => {
    // Investigation responses use 403 for both invalid sessions and denied access. Only the session endpoint can distinguish them.
    void auth.restoreSession().then((restored) => { if (!restored) endSession() }).catch(() => {})
  }, [auth, endSession])
  const observation = useObservationSnapshot(session, selectedCluster, endSession)
  const { targets: deregisterTargets, removeTarget } = useDeregisterTargets(Boolean(session && policy.enrollmentAvailable &&
    (page === 'clusters' || selectedCluster)))
  const [connectionNotice, setConnectionNotice] = useState('')
  const connectionActions = (cluster: Cluster) => {
    const target = deregisterTargets.find(item => item.clusterId === cluster.id)
    return target && <ClusterConnectionActions key={target.intent} target={target} name={cluster.name} onDeregister={id => {
      removeTarget(id)
      setConnectionNotice(`${cluster.name} was deregistered from Console observation.`)
      if (selectedCluster?.id === id) {
        setSelectedCluster(undefined)
        setClusterRoute(undefined)
        window.location.hash = '#/clusters'
      }
      observation.refresh()
    }}/>
  }
  const clusterDetailError = observation.detailError
  const rawDetail = observation.detail
  const effectiveDetail = displayValues(rawDetail)
  const data = observation.data && displayValues({
    ...observation.data,
    clusters: localKubeconfig && auth.mode === 'prototype' && observation.data.source === 'fixture'
      ? [...observation.data.clusters, localKubeconfigCluster] : observation.data.clusters,
    evidence: observation.data.evidence.map(item => ({
      ...(rawDetail && (item.cluster === rawDetail.id || item.cluster === rawDetail.name)
        ? { ...item, freshness: conservativeVerdict(item.freshness, rawDetail.freshness, lifecycleObservationVerdict(rawDetail)) } : item),
      title: evidenceTitle(item),
    })),
  })
  const openCluster = (cluster: Cluster) => {
    setSelectedCluster(cluster)
    setClusterRoute(cluster.id)
    if (window.location.hash !== clusterHash(cluster.id)) {
      ownClusterHash.current = clusterHash(cluster.id)
      window.location.hash = clusterHash(cluster.id)
    }
  }
  // A cluster address opened directly (reload, bookmark, link) resolves once this session's catalogue is
  // loaded. A cluster the session cannot see falls back to the list; nothing is fetched by guessing.
  useEffect(() => {
    if (!clusterRoute || !data || selectedCluster?.id === clusterRoute) return
    const cluster = data.clusters.find(item => item.id === clusterRoute)
    if (cluster) setSelectedCluster(cluster)
    else {
      setConnectionNotice('That cluster is not available in this session.')
      window.location.replace('#/clusters')
    }
  }, [clusterRoute, data, selectedCluster])
  useEffect(() => {
    const onHash = () => {
      // The address change that opening a cluster caused itself is not a navigation: keep the view as is.
      if (ownClusterHash.current === window.location.hash) { ownClusterHash.current = undefined; return }
      ownClusterHash.current = undefined
      const routeId = clusterIdFromHash()
      setPage(pageFromHash())
      setClusterRoute(routeId)
      setSelectedCluster(current => current && current.id === routeId ? current : undefined)
      // Returning from a detail to the list keeps the focus target of the cluster just closed.
      setReturnToClusterId(current => window.location.hash === '#/clusters' ? current : undefined)
      setShellCluster(undefined)
      setMenuOpen(false)
      window.scrollTo({ top: 0, behavior: 'auto' })
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && (setSelectedEvidence(undefined), setShellCluster(undefined), setMenuOpen(false))
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const entryTitle = demoAuthentication ? (authError ? 'Demo-Sitzung nicht verfügbar' : 'Demo-Sitzung beendet') : 'Sign in'
  const okAiPageTitle = fixtureOkaiUi || liveOkaiUi || productUi
    ? page === 'ok-ai' ? 'OK AI Hub' : page === 'ask-okai' ? 'Ask OKAI' : undefined
    : undefined
  const title = useMemo(() => !session ? entryTitle : selectedCluster?.name ?? okAiPageTitle ?? (page === 'local-users' || page === 'set-password' ? 'Users' : page === 'users' ? 'User & Project Management' : page === 'wjax' ? 'W-JAX Local Kubernetes' : page === 'register' ? 'Register Existing Cluster' : page === 'register-lifecycle' ? 'Lifecycle Registration Draft' : page === 'addons' ? 'Add-ons' : page === 'settings' ? 'Settings' : NAV.find((item) => item.id === page)?.label), [entryTitle, okAiPageTitle, page, selectedCluster, session])
  useEffect(() => { document.title = `${title} · ${branding.productName}` }, [title, branding.productName])

  const vmCoverage = useConnectedVirtualMachines(session ? data : undefined, page === 'virtual-machines', session, endSession)
  // Founder D3: a fresh installation opens the browser first-time setup instead of the sign-in.
  const [needsSetup, setNeedsSetup] = useState(false)
  useEffect(() => {
    if (session || !localUsersEnabled || authStatus === 'checking') return
    let active = true
    void setupRequired().then(value => { if (active) setNeedsSetup(value) })
    return () => { active = false }
  }, [session, authStatus])
  if (authStatus === 'checking') return <AuthLoading/>
  if (!session && demoAuthentication) return <DemoSessionNotice title={entryTitle}/>
  if (!session && needsSetup && localUsersEnabled) return <FirstSetup onDone={() => setNeedsSetup(false)}/>
  if (!session && page === 'set-password' && localUsersEnabled) return <SetPassword onDone={() => { window.location.hash = '#/overview' }}/>
  if (!session) return <AuthEntry onAuthenticated={setSession} authMode={auth.mode} onStartOidc={auth.startOidc} onAuthenticateLocal={auth.authenticateLocal} onAuthenticateOrdinary={policy.canonicalLocalLogin && auth.mode === 'breakglass' ? credentials => auth.authenticateLocal(credentials, 'Local') : undefined} serviceError={authError} onRetry={() => setAuthAttempt((attempt) => attempt + 1)}/>
  const publicDemo = publicDemoBuild() && auth.mode === 'prototype' && consoleDataMode === 'fixture'
  // The signed-in identity and its sign-out, shared by the sidebar and the failure view that replaces the shell.
  const sessionAccount = (className: string) => <div className={className}><div className="avatar">{session.identity.split(/\s+/).map((part) => part[0]).slice(0, 2).join('').toUpperCase()}</div><span><strong>{session.identity}</strong><small>{signOutError ?? sessionMethodLabel(session, { simulated: publicDemo, fixtureIdentity })}</small></span><button className="signout-button" aria-label={`Sign out of ${branding.productName}`} disabled={signingOut} onClick={signOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button></div>
  if (observation.error && !data) return <LoadFailure error={observation.error} retry={observation.retry} account={sessionAccount('sidebar-footer load-failure-account')}/>
  if (!data) return <EmptyLoading/>
  const latestShellCluster = shellCluster && (effectiveDetail?.id === shellCluster.id ? effectiveDetail : data.clusters.find(item => item.id === shellCluster.id) ?? { ...shellCluster, freshness: 'Unknown' as const })
  // Live observation behind real authentication carries no prototype wording.
  const live = consoleDataMode === 'bff' && auth.mode !== 'prototype'
  const activePage = selectedCluster ? 'clusters' : page
  const okAiAccessible = askOkaiAvailable && session.method === 'oidc'
  const view = selectedCluster
    ? <ClusterDetail cluster={effectiveDetail ?? selectedCluster} data={data} generation={observation.generation} detailError={clusterDetailError} kubeconfigEnabled={data.source === 'bff' && auth.mode !== 'prototype'} preferLocalKubeconfig={session.method === 'local' && !session.exceptionalMethod} connectionActions={connectionActions(selectedCluster)} onSessionEnded={endSession} close={() => {
        setReturnToClusterId(selectedCluster.id)
        setSelectedCluster(undefined)
        setClusterRoute(undefined)
        window.location.hash = '#/clusters'
      }} openEvidence={setSelectedEvidence} openShell={(cluster) => { setSelectedEvidence(undefined); setShellCluster(cluster) }}/>
    : page === 'wjax' && wjaxLocalPreviewEnabled && WjaxClusterView
      ? <Suspense fallback={<p role="status">Loading local Kubernetes view…</p>}><WjaxClusterView/></Suspense>
    : (page === 'local-users' || page === 'set-password') && localUsersEnabled && session.method === 'local' && !session.exceptionalMethod
      ? <LocalUsers currentUsername={session.identity} onSessionEnded={endSession}/>
    : page === 'users' && wjaxLocalPreviewEnabled && UserProjectManagement
      ? <Suspense fallback={<p role="status">Loading identity & access preview…</p>}><UserProjectManagement/></Suspense>
    : productUi && ProductHub && ObservedAsk && okAiPageTitle
      ? product && !signingOut
        ? <Suspense fallback={<p role="status">Loading {okAiPageTitle}…</p>}>
          {page === 'ok-ai' ? <ProductHub endSession={endSession}/> : <ObservedAsk endSession={endSession}/>}
        </Suspense>
        : <p role="status">Investigations are unavailable in this Console session.</p>
    : (fixtureOkaiUi || liveOkaiUi) && okAiPageTitle
      ? okAiAccessible && OkAiHub
        ? <Suspense fallback={<p role="status">Loading {okAiPageTitle}…</p>}>{page === 'ok-ai' ? <OkAiHub onAccessDenied={checkDemoSession}/> : <AskOkai live={Boolean(livePilot || liveKindFixture)} functional={policy.policy === 'okai-functional-local-development'} onAccessDenied={checkDemoSession}/>}</Suspense>
        : <p role="status">Investigations are unavailable in this Console session.</p>
    : page === 'settings' ? <Settings management={product && !signingOut ? { changed: () => setSettingsRevision(n => n + 1), endSession } : undefined}/>
    : page === 'gitops-skills' ? <GitOpsSkillsPreview/>
    : page === 'addons' ? <AddOns data={data} generation={observation.generation} session={session} onSessionEnded={endSession}/>
    : page === 'overview' || (NAV.some((item) => item.id === page) && !navigation(data).some((item) => item.id === page)) ? <Overview data={data} generation={observation.generation} onSessionEnded={endSession} publicDemo={publicDemo} openCluster={openCluster} openEvidence={setSelectedEvidence}/>
    : page === 'clusters' ? <Clusters data={data} controls={clusterList} onControlsChange={setClusterList} returnToClusterId={returnToClusterId} openCluster={openCluster} openEvidence={setSelectedEvidence} connectionActions={connectionActions} canRegister={canRegister}/>
    : page === 'virtual-machines' ? <>
      <PageTitle eyebrow="Infrastructure inventory" title="Virtual Machines" description="Read-only virtual machine inventory across the connected infrastructure clusters visible to you."/>
      <VirtualMachineInventoryView {...vmCoverage} showClusters/>
    </>
    : page === 'workloads' ? <>
      <Workloads claims={data.claims} data={data} generation={observation.generation} openEvidence={setSelectedEvidence} onSessionEnded={endSession}/>
      {okAiAccessible && WorkloadInvestigationLinks && <Suspense fallback={null}><WorkloadInvestigationLinks onAccessDenied={checkDemoSession}/></Suspense>}
    </>
    : page === 'workspaces' ? <DeveloperWorkspaces/>
    : page === 'agents' ? <Agents data={data} openEvidence={setSelectedEvidence}/>
    : page === 'capabilities' ? <Capabilities data={data} openEvidence={setSelectedEvidence}/>
    : page === 'evidence' ? <Evidence data={data} openEvidence={setSelectedEvidence}/>
    : page === 'register' && policy.enrollmentAvailable ? <RegisterObservedCluster lifecycleAvailable={policy.clusterLifecycleAvailable}
      openRegisteredCluster={async name => {
        const cluster = await consoleData.getCluster(`cluster-${name}`, new AbortController())
        if (!cluster) throw new Error('The cluster detail is not available yet.')
        openCluster(cluster)
      }}/>
    : !policy.clusterLifecycleAvailable ? <LifecycleUnavailable/>
    : <LifecycleRegistrationDraft prototype={page === 'register'}/>

  return <div className={`app-shell${navCollapsed ? ' app-shell--nav-collapsed' : ''}`} data-ui={appearance}>
    <a href="#main-content" className="skip-link">Skip to content</a>
    <aside className={`sidebar ${menuOpen ? 'open' : ''}${askOkaiAvailable || (product && pilotSession === session) ? ' sidebar--okai' : ''}${navCollapsed ? ' sidebar--collapsed' : ''}`}>
      <div className="brand"><img src={branding.logoUrl} alt={branding.logoAlt}/><div><strong>{branding.productShortName}</strong><span>{branding.productTagline}</span></div><button className="menu-close" onClick={() => setMenuOpen(false)} aria-label="Close navigation"><Icon name="x"/></button><button className="nav-collapse" aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'} aria-expanded={!navCollapsed} onClick={toggleNav}><Icon name="panel"/></button></div>
      {prototypesVisible() && <div className="context-switcher"><span className="context-mark">OK</span><span><small>Distribution</small><strong>OpenKubes Platform</strong></span><Icon name="chevron" size={15}/></div>}
      <nav aria-label="Primary navigation">
        {navigation(data).map((item) => <a href={`#/${item.id}`} aria-current={activePage === item.id ? 'page' : undefined} className={activePage === item.id ? 'active' : ''} key={item.id}><Icon name={item.id}/><span><strong>{item.label}{item.planned && <> <PlannedBadge/></>}</strong><small>{item.caption}</small></span></a>)}
        {((product && pilotSession === session) || ((fixtureOkaiUi || liveOkaiUi) && okAiAccessible)) && <a href="#/ok-ai" aria-current={activePage === 'ok-ai' ? 'page' : activePage === 'ask-okai' ? 'location' : undefined} className={okAiPageTitle ? 'active' : ''}><Icon name="spark"/><span><strong>OK AI</strong><small>Investigate & verify</small></span></a>}
        {/* ADR-049: Add-ons after the product pages, above administration and the account area. */}
        <span className="nav-group">Extensions</span>
        <AddOnsNavLink active={activePage === 'addons'} icon={<Icon name="addons"/>}/>
        {((localUsersEnabled && session.method === 'local' && !session.exceptionalMethod) || wjaxLocalPreviewEnabled) && <span className="nav-group">Administration</span>}
        {localUsersEnabled && session.method === 'local' && !session.exceptionalMethod && <a href="#/local-users" aria-current={activePage === 'local-users' ? 'page' : undefined} className={activePage === 'local-users' ? 'active' : ''}><Icon name="users"/><span><strong>Users</strong><small>Local accounts & roles</small></span></a>}
        {wjaxLocalPreviewEnabled && <a href="#/users" className={page === 'users' ? 'active' : ''}><Icon name="shield"/><span><strong>User & Project Management</strong><small>Preview · identity & access</small></span></a>}
      </nav>
      <div className="sidebar-spacer"/>
      {canRegister ? <div className="cluster-quick-actions"><a href="#/register" className={`create-nav register-nav ${page === 'register' ? 'active' : ''}`}><Icon name="register"/><span><strong>Register Existing Cluster</strong><small>Connect external infrastructure</small></span></a></div> : null}
      <PoweredBy className="sidebar-powered-by"/>
      {/* Platform-wide, independent of the selected cluster; directly above the account. */}
      <div className="sidebar-settings"><a href="#/settings" aria-current={activePage === 'settings' ? 'page' : undefined} className={`create-nav${activePage === 'settings' ? ' active' : ''}`}><Icon name="settings"/><span><strong>Settings</strong><small>Platform-wide</small></span></a></div>
      {sessionAccount('sidebar-footer')}
    </aside>
    {menuOpen && <button className="nav-scrim" aria-label="Close navigation" onClick={() => setMenuOpen(false)}/>}
    <div className="main-column">
      <header className="topbar"><div className="compact-brand"><button className="mobile-menu" onClick={() => setMenuOpen(true)} aria-label="Open navigation"><Icon name="menu"/></button><img src={branding.logoUrl} alt={branding.logoAlt}/></div><div className="breadcrumbs"><span>{branding.productShortName}</span><Icon name="chevron" size={13}/><strong>{title}</strong></div><div className="top-actions">{prototypesVisible() && <><label className="global-search"><Icon name="search"/><span className="sr-only">Search platform</span><input placeholder="Search contracts, clusters, evidence…"/><kbd>⌘ K</kbd></label><button className="icon-button notification" aria-label="Notifications"><Icon name="bell"/><span/></button><div className="environment"><span><small>Environment</small><strong>Community preview</strong></span></div></>}<AppearanceSelector value={appearance} onChange={setAppearance}/></div></header>
      <main id="main-content" className={page === 'clusters' || selectedCluster ? 'content content--clusters' : 'content'} tabIndex={-1}>{publicDemo && <div role="note" aria-label="Simulated demo" style={{ padding: "12px 16px", marginBottom: 18, border: "1px solid #65a5d255", borderRadius: 10, background: "#e8f5ff", color: "#15375b", fontSize: 14 }}><strong>SIMULATED DEMO</strong> · Sample cluster data only. No live infrastructure or AI service is connected.</div>}{observation.error && <div className="data-warning" role="alert"><Icon name="clock"/><div><strong>Observation refresh failed</strong><span>{observation.error.message.slice(0, 240)}{observation.error.correlationId ? ` · Correlation ID ${observation.error.correlationId.slice(0, 128)}` : ''}</span><button className="secondary-button" disabled={observation.loading} onClick={observation.retry}>Retry safely</button></div></div>}{connectionNotice && activePage === 'clusters' && <p role="status">{connectionNotice}</p>}{view}<footer className="product-footer"><span>{live
        ? terms.whiteLabel ? `${branding.productName} · Built on OpenKubes Console` : 'OpenKubes Platform Console'
        : terms.whiteLabel ? `${branding.productName} Prototype · Built on OpenKubes Console` : `${branding.productName} Prototype`}</span><span>{page === 'wjax' && wjaxLocalPreviewEnabled ? 'W-JAX local Reader · read-only Kubernetes observation' : <>{data.presentationVersion} · {consoleDataMode === 'bff' ? 'Console BFF' : 'deterministic fixtures'}</>}</span></footer></main>
    </div>
    {/* The OK AI diagnostic is a read-only preview without a live AI backend. */}
    {prototypesVisible() && !okAiPageTitle && !(page === 'wjax' && wjaxLocalPreviewEnabled) && <DiagnosticWidget generation={observation.generation} data={data} openEvidence={setSelectedEvidence}/>}
    {selectedEvidence && <EvidenceDrawer observedStale={observation.originalEvidence?.some(item => item.id === selectedEvidence.id && item.cluster === selectedEvidence.cluster && item.freshness === 'Stale')} fixture={data.source !== 'bff'} item={data.evidence.find(item => item.id === selectedEvidence.id && item.cluster === selectedEvidence.cluster) ?? { ...selectedEvidence, freshness: 'Unknown' }} close={() => setSelectedEvidence(undefined)}/>}
    {latestShellCluster && <ClusterShell generation={observation.generation} observedAt={data.generatedAt} cluster={latestShellCluster} source={data.source} presentation={consoleDataMode === 'bff' ? clusterReadinessPresentation(latestShellCluster, data) : undefined} close={() => setShellCluster(undefined)}/>}
  </div>
}
