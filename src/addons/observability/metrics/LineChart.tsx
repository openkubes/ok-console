import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

export type ChartSeries = { name: string, label: string, /** A CSS colour, for example var(--obs-series-1). */ color: string, points: Array<number | null> }

const H = 240, LEFT = 64, RIGHT = 12, TOP = 12, BOTTOM = 28
const plotH = H - TOP - BOTTOM

// The drawing follows the container's pixel width, so text keeps its size on every screen.
function useWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(720)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(280, Math.round(entry.contentRect.width))))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

// A "nice" tick step (1, 2, 2.5 or 5 × 10^n) so that four steps cover the maximum.
function niceStep(max: number) {
  const raw = max / 4 || 1
  const power = 10 ** Math.floor(Math.log10(raw))
  return ([1, 2, 2.5, 5, 10].find(factor => factor * power >= raw) ?? 10) * power
}
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16)

/**
 * One measure over time: thin 2px lines on one y-axis from zero, recessive grid, a legend for two or more series, and a
 * crosshair with a tooltip on hover or keyboard focus (Arrow keys, Home, End). Gaps (null) are drawn as gaps.
 * The numbers themselves are always available in the table that accompanies each chart.
 */
export function LineChart({ label, series, start, stepSeconds, format, unit = 1 }: {
  label: string, series: ChartSeries[], start: string, stepSeconds: number, format: (value: number) => string,
  /** Ticks fall on nice multiples of this unit, for example 2^30 for GiB. */
  unit?: number,
}) {
  const formatAxis = (value: number) => value === 0 ? '0' : format(value)
  const id = useId()
  const [ref, W] = useWidth()
  const plotW = W - LEFT - RIGHT
  const [index, setIndex] = useState<number>()
  const count = Math.max(0, ...series.map(item => item.points.length))
  const startMs = Date.parse(start)
  const step = niceStep(Math.max(0, ...series.flatMap(item => item.points.filter((point): point is number => point !== null))) / unit) * unit
  const top = step * 4
  const x = (i: number) => LEFT + (count > 1 ? i / (count - 1) : 0) * plotW
  const y = (value: number) => TOP + (1 - value / top) * plotH
  const path = (points: Array<number | null>) => points.reduce((d, point, i) =>
    point === null ? d : `${d}${i === 0 || points[i - 1] === null ? 'M' : 'L'}${x(i).toFixed(1)},${y(point).toFixed(1)}`, '')
  const at = (i: number) => startMs + i * stepSeconds * 1000
  const parts = W < 480 ? 2 : 4
  const ticks = count > 1 ? Array.from({ length: parts + 1 }, (_, part) => Math.round(part * (count - 1) / parts)) : [0]
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const position = ((event.clientX - box.left) / box.width) * W
    setIndex(Math.min(count - 1, Math.max(0, Math.round((position - LEFT) / plotW * (count - 1)))))
  }
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowLeft' ? Math.max(0, (index ?? count - 1) - 1) : event.key === 'ArrowRight' ? Math.min(count - 1, (index ?? 0) + 1) : undefined
    if (next === undefined) return
    event.preventDefault()
    setIndex(next)
  }
  const rows = index === undefined ? [] : series.map(item => ({ item, value: item.points[index] ?? null }))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1))
  return <figure className="obs-chart" aria-labelledby={`${id}-label`}>
    <figcaption id={`${id}-label`} className="sr-only">{label}. Use the Arrow keys to read values; the table below lists them.</figcaption>
    {series.length > 1 && <ul className="obs-legend" aria-label="Series">
      {series.map(item => <li key={item.name}><span className="obs-swatch" style={{ background: item.color }}/>{item.label}</li>)}
    </ul>}
    <div ref={ref} className="obs-chart-plot" tabIndex={0} role="group" aria-label={label} onKeyDown={key} onFocus={() => setIndex(current => current ?? count - 1)}
      onBlur={() => setIndex(undefined)}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true" onPointerMove={move} onPointerLeave={() => setIndex(undefined)}>
        {[0, 1, 2, 3, 4].map(part => <g key={part} className="obs-grid">
          <line x1={LEFT} x2={W - RIGHT} y1={y(part * step)} y2={y(part * step)}/>
          <text x={LEFT - 8} y={y(part * step)} dy="0.32em" textAnchor="end">{formatAxis(part * step)}</text>
        </g>)}
        {ticks.map(i => <text key={i} className="obs-axis" x={x(i)} y={H - 8} textAnchor={i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}>{time(at(i))}</text>)}
        {series.map(item => <path key={item.name} d={path(item.points)} fill="none" stroke={item.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"/>)}
        {index !== undefined && <g className="obs-crosshair">
          <line x1={x(index)} x2={x(index)} y1={TOP} y2={TOP + plotH}/>
          {series.map(item => item.points[index] === null ? null
            : <circle key={item.name} cx={x(index)} cy={y(item.points[index]!)} r={4.5} fill={item.color}/>)}
        </g>}
        <rect x={LEFT} y={TOP} width={plotW} height={plotH} fill="transparent"/>
      </svg>
      {index !== undefined && <div className={`obs-tooltip${x(index) > W * 0.6 ? ' left' : ''}`} style={{ left: `${(x(index) / W) * 100}%` }} aria-live="polite">
        <strong>{time(at(index))} UTC</strong>
        <ul>{rows.map(({ item, value }) => <li key={item.name}><span className="obs-swatch" style={{ background: item.color }}/>
          <span>{item.label}</span><span className="obs-tooltip-value">{value === null ? 'No data' : format(value)}</span></li>)}</ul>
      </div>}
    </div>
  </figure>
}
