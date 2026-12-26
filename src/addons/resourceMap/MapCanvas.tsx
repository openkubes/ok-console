import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { CARD, layout, lineage, RELATIONS, type Graph, type Placed } from './model'

type View = { x: number, y: number, k: number }
const MIN = 0.2, MAX = 2
const clamp = (k: number) => Math.min(MAX, Math.max(MIN, k))
const short = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text
const ABBREVIATION: Record<string, string> = {
  Ingress: 'ING', PersistentVolume: 'PV', StorageClass: 'SC', Service: 'SVC', Deployment: 'DEPLOY', StatefulSet: 'STS', DaemonSet: 'DS', CronJob: 'CRONJOB', ReplicaSet: 'RS', Job: 'JOB', Pod: 'POD', Node: 'NODE', PersistentVolumeClaim: 'PVC',
}
const LABEL = Object.fromEntries(RELATIONS.map(item => [item.key, item.label]))

// A connector from the right edge of one card to the left edge of a card in a later column.
function connector(source: Placed, target: Placed) {
  const x1 = source.x + CARD.width, y1 = source.y + CARD.height / 2, x2 = target.x, y2 = target.y + CARD.height / 2
  const bend = Math.max(40, (x2 - x1) / 2)
  return `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
}

/**
 * The interactive map: drag or Arrow keys to pan, wheel, buttons or +/− to zoom, Fit (or 0) to see everything. Cards are
 * buttons (Tab, Enter or Space) that select an item; a selection highlights the item and its direct relations.
 */
export function MapCanvas({ graph, selected, onSelect, label, reserve = 0 }: {
  graph: Graph, selected?: string, onSelect: (id: string | undefined) => void, label: string,
  /** Width in pixels covered on the right by an overlay (the inspector): a selected card is panned out from under it. */
  reserve?: number,
}) {
  const placed = useMemo(() => layout(graph), [graph])
  const byId = useMemo(() => new Map(placed.nodes.map(node => [node.id, node])), [placed])
  const frame = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 })
  const drag = useRef<{ x: number, y: number, view: View, moved: boolean }>(undefined)
  // Until the reader zooms or pans, the map follows the width of its frame (which changes when the inspector opens).
  const touched = useRef(false)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = frame.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([item]) => setWidth(Math.round(item.contentRect.width)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  // Initially fit the width, but never below a readable 55 % (narrow screens pan instead); Fit shows everything.
  const widthScale = width ? clamp(Math.max(Math.min(width / placed.width, 1), 0.55)) : 1
  const height = Math.round(Math.min(640, Math.max(280, placed.height * widthScale + 56)))

  const fit = useCallback((all: boolean) => {
    if (!width) return
    // Fit everything on request; otherwise fit the width (never above 100 %) so the map reads from the top.
    const k = all ? clamp(Math.min(width / placed.width, height / placed.height, 1)) : widthScale
    setView({ k, x: Math.max(0, (width - placed.width * k) / 2), y: all ? Math.max(0, (height - placed.height * k) / 2) : 0 })
  }, [width, height, widthScale, placed.width, placed.height])
  useEffect(() => { if (!touched.current) fit(false) }, [fit])
  const zoom = useCallback((factor: number, cx?: number, cy?: number) => setView(current => {
    touched.current = true
    const box = frame.current?.getBoundingClientRect()
    const px = cx ?? (box ? box.width / 2 : 0), py = cy ?? (box ? box.height / 2 : 0)
    const k = clamp(current.k * factor)
    return { k, x: px - (px - current.x) * (k / current.k), y: py - (py - current.y) * (k / current.k) }
  }), [])
  // The wheel zooms the map, not the page: that needs a non-passive listener.
  useEffect(() => {
    const element = frame.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const box = element.getBoundingClientRect()
      zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - box.left, event.clientY - box.top)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [zoom])

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('.map-card')) return
    drag.current = { x: event.clientX, y: event.clientY, view, moved: false }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    if (!start) return
    const dx = event.clientX - start.x, dy = event.clientY - start.y
    if (Math.abs(dx) + Math.abs(dy) > 3) { start.moved = true; touched.current = true }
    setView({ ...start.view, x: start.view.x + dx, y: start.view.y + dy })
  }
  const up = () => {
    if (drag.current && !drag.current.moved) onSelect(undefined)
    drag.current = undefined
  }
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    const moves: Record<string, [number, number]> = { ArrowLeft: [48, 0], ArrowRight: [-48, 0], ArrowUp: [0, 48], ArrowDown: [0, -48] }
    if (event.key in moves) { event.preventDefault(); touched.current = true; const [dx, dy] = moves[event.key]; setView(current => ({ ...current, x: current.x + dx, y: current.y + dy })) }
    else if (event.key === '+' || event.key === '=') zoom(1.2)
    else if (event.key === '-') zoom(1 / 1.2)
    else if (event.key === '0') { touched.current = false; fit(true) }
    else if (event.key === 'Escape') onSelect(undefined)
  }

  // Keep the selected card in view, clear of the overlay: when the selection or the frame changes, not on a background
  // refresh (a new inventory rebuilds byId with the same content and must not pan the reader's view back).
  const byIdRef = useRef(byId)
  byIdRef.current = byId
  useEffect(() => {
    const card = selected ? byIdRef.current.get(selected) : undefined
    if (!card || !width) return
    setView(current => {
      const left = card.x * current.k + current.x, right = (card.x + CARD.width) * current.k + current.x
      const limit = width - reserve - 16
      const dx = right > limit ? limit - right : left < 16 ? 16 - left : 0
      if (!dx) return current
      touched.current = true
      return { ...current, x: current.x + dx }
    })
  }, [selected, width, reserve])
  const path = useMemo(() => selected ? lineage(graph, selected) : undefined, [graph, selected])
  const select = (id: string) => onSelect(id === selected ? undefined : id)
  return <div className="map-canvas">
    <div className="map-toolbar" role="toolbar" aria-label="Map view">
      <button type="button" className="map-tool" onClick={() => zoom(1.2)} aria-label="Zoom in">+</button>
      <button type="button" className="map-tool" onClick={() => zoom(1 / 1.2)} aria-label="Zoom out">−</button>
      <button type="button" className="map-tool" onClick={() => { touched.current = false; fit(true) }}>Fit</button>
      <span className="map-zoom" aria-live="polite">{Math.round(view.k * 100)} %</span>
    </div>
    <div ref={frame} className="map-frame" style={{ height }} tabIndex={0} role="group" aria-label={`${label}. Drag or use the Arrow keys to pan, + and − to zoom, 0 to fit.`}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = undefined }} onKeyDown={keys}>
      <svg className="map-svg" width="100%" height="100%">
        <defs>
          {RELATIONS.map(item => <marker key={item.key} id={`map-arrow-${item.key}`} viewBox="0 0 8 8" refX="7.5" refY="4" markerWidth="7" markerHeight="7"
            orient="auto"><path d="M0,0 L8,4 L0,8 z" className={`map-arrow map-arrow-${item.key}`}/></marker>)}
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {placed.headings.map(heading => <text key={heading.column} className="map-heading" x={heading.x + 2} y={CARD.pad + 12}>{heading.label}</text>)}
          {graph.edges.map(edge => {
            const source = byId.get(edge.source), target = byId.get(edge.target)
            if (!source || !target) return null
            const active = Boolean(path?.edges.has(edge.id))
            return <path key={edge.id} d={connector(source, target)} markerEnd={`url(#map-arrow-${edge.relation})`}
              className={`map-edge map-edge-${edge.relation}${active ? ' active' : selected ? ' dim' : ''}`}>
              <title>{`${source.name} → ${target.name}: ${LABEL[edge.relation]}`}</title>
            </path>
          })}
          {placed.nodes.map(node => <g key={node.id} transform={`translate(${node.x},${node.y})`} role="button" tabIndex={0} aria-pressed={node.id === selected}
            className={`map-card map-tone-${node.status.tone}${node.id === selected ? ' selected' : path && !path.nodes.has(node.id) ? ' dim' : ''}`}
            aria-label={`${node.kubernetesKind} ${node.namespace ? `${node.namespace}/` : ''}${node.name}, ${node.status.label}`}
            onClick={() => select(node.id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(node.id) } }}>
            <title>{`${node.kubernetesKind} ${node.namespace ? `${node.namespace}/` : ''}${node.name} · ${node.status.label}`}</title>
            <rect className="map-card-box" width={CARD.width} height={CARD.height} rx={8}/>
            <rect className="map-card-stripe" x={0} y={0} width={4} height={CARD.height} rx={2}/>
            <text className="map-card-kind" x={14} y={19}>{ABBREVIATION[node.kubernetesKind] ?? node.kubernetesKind}{node.namespace ? ` · ${short(node.namespace, 16)}` : ''}</text>
            <text className="map-card-name" x={14} y={39}>{short(node.name, 22)}</text>
            <circle className="map-card-dot" cx={CARD.width - 14} cy={15} r={4.5}/>
          </g>)}
        </g>
      </svg>
    </div>
  </div>
}
