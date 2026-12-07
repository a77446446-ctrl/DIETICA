import React, { useEffect, useId, useMemo, useState } from 'react'

export interface WeightPoint {
  date: string
  weightKg: number
  time?: string
}

interface WeightSparkChartProps {
  weightHistory: WeightPoint[]
  currentWeightKg: number
  targetWeightKg: number
  goal?: 'lose' | 'maintain' | 'gain'
  variant?: 'compact' | 'full'
}

function buildSmoothPath(coords: Array<{ x: number; y: number }>): string {
  if (coords.length === 0) return ''
  if (coords.length === 1) return `M ${coords[0].x} ${coords[0].y}`
  if (coords.length === 2) {
    const midX = (coords[0].x + coords[1].x) / 2
    return `M ${coords[0].x} ${coords[0].y} C ${midX.toFixed(1)} ${coords[0].y}, ${midX.toFixed(1)} ${coords[1].y}, ${coords[1].x} ${coords[1].y}`
  }

  let d = `M ${coords[0].x} ${coords[0].y}`
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)]
    const p1 = coords[i]
    const p2 = coords[i + 1]
    const p3 = coords[Math.min(coords.length - 1, i + 2)]

    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = p1.y + (p2.y - p0.y) / 6
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = p2.y - (p3.y - p1.y) / 6

    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x} ${p2.y}`
  }
  return d
}

function formatShortDateRu(iso: string, time?: string): string {
  const dt = new Date(`${iso}T12:00:00`)
  const datePart = Number.isNaN(dt.getTime())
    ? iso
    : dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '')
  return time ? `${datePart}, ${time}` : datePart
}

function formatSignedWeight(weight: number) {
  const sign = weight > 0 ? '+' : weight < 0 ? '−' : ''
  return `${sign}${Math.abs(weight).toFixed(1)} кг`
}

export const WeightSparkChart: React.FC<WeightSparkChartProps> = ({
  weightHistory,
  currentWeightKg,
  targetWeightKg,
  goal = 'lose',
  variant = 'compact',
}) => {
  const uid = useId().replace(/:/g, '')
  const isCompact = variant === 'compact'
  const width = isCompact ? 320 : 480
  const height = isCompact ? 116 : 190
  const padLeft = isCompact ? 36 : 44
  const padRight = isCompact ? 14 : 18
  const padTop = isCompact ? 18 : 22
  const padBottom = isCompact ? 20 : 26

  const pts = useMemo(() => {
    const limit = isCompact ? 10 : 16
    const sliced = weightHistory.slice(-limit)
    if (sliced.length === 0) {
      return [{ date: new Date().toISOString().slice(0, 10), weightKg: currentWeightKg }]
    }
    return sliced
  }, [weightHistory, currentWeightKg, isCompact])

  const [activeIdx, setActiveIdx] = useState(pts.length - 1)

  useEffect(() => {
    setActiveIdx(pts.length - 1)
  }, [pts.length, pts[pts.length - 1]?.weightKg])

  const chart = useMemo(() => {
    const vals = pts.map((p) => p.weightKg)
    const rawMin = Math.min(...vals, targetWeightKg)
    const rawMax = Math.max(...vals, targetWeightKg)
    const rawSpan = rawMax - rawMin
    const padding = Math.max(0.8, rawSpan * 0.22)
    const minW = Math.floor((rawMin - padding) * 10) / 10
    const maxW = Math.ceil((rawMax + padding) * 10) / 10
    const span = Math.max(1, maxW - minW)

    const plotW = width - padLeft - padRight
    const plotH = height - padTop - padBottom

    const toY = (val: number) => {
      const y = padTop + plotH - ((val - minW) / span) * plotH
      return Number(y.toFixed(1))
    }

    const coords = pts.map((pt, idx) => {
      const x =
        pts.length === 1
          ? padLeft + plotW / 2
          : padLeft + (idx / (pts.length - 1)) * plotW
      const y = toY(pt.weightKg)
      const prevVal = idx > 0 ? pts[idx - 1].weightKg : pt.weightKg
      const stepDelta = Math.round((pt.weightKg - prevVal) * 10) / 10
      return { x: Number(x.toFixed(1)), y, pt, idx, stepDelta }
    })

    const yGoal = toY(targetWeightKg)
    const yBottom = padTop + plotH
    const linePath = buildSmoothPath(coords)
    const areaPath =
      coords.length >= 2
        ? `${linePath} L ${coords[coords.length - 1].x} ${yBottom} L ${coords[0].x} ${yBottom} Z`
        : ''

    return { minW, maxW, yGoal, yBottom, plotW, coords, linePath, areaPath }
  }, [pts, targetWeightKg, width, height, padLeft, padRight, padTop, padBottom])

  const safeIdx = Math.min(Math.max(0, activeIdx), chart.coords.length - 1)
  const activeCoord = chart.coords[safeIdx]
  const delta = activeCoord?.stepDelta || 0
  const toGoal = Math.round((activeCoord.pt.weightKg - targetWeightKg) * 10) / 10

  const isDeltaGood =
    delta === 0
      ? true
      : goal === 'gain'
        ? delta > 0
        : goal === 'lose'
          ? delta < 0
          : Math.abs(activeCoord.pt.weightKg - targetWeightKg) <= 1

  const gradAreaId = `weight-area-${uid}`
  const gradLineId = `weight-line-${uid}`
  const glowFilterId = `weight-glow-${uid}`

  return (
    <div className="weight-chart-shell">
      <div className="weight-chart-hud">
        <div className="weight-chart-stat">
          <span className="weight-chart-value">
            <span className="dot" style={{ background: 'var(--lime-1)' }} />
            {activeCoord.pt.weightKg.toFixed(1)} кг
          </span>
          <span className="weight-chart-caption" title={formatShortDateRu(activeCoord.pt.date, activeCoord.pt.time)}>
            {formatShortDateRu(activeCoord.pt.date, activeCoord.pt.time)}
          </span>
        </div>
        <div className="weight-chart-stat">
          <span
            className="weight-chart-value"
            style={{ color: safeIdx === 0 || delta === 0 ? 'var(--text-secondary)' : isDeltaGood ? 'var(--accent-ink)' : 'var(--c-warn)' }}
          >
            {safeIdx === 0 ? '—' : formatSignedWeight(delta)}
          </span>
          <span className="weight-chart-caption">К прошлому</span>
        </div>
        <div className="weight-chart-stat">
          <span className="weight-chart-value">{formatSignedWeight(-toGoal)}</span>
          <span className="weight-chart-caption">До цели</span>
        </div>
      </div>

      {/* Живой SVG-график с переливом, градиентом и пунктиром цели */}
      <div className="weight-chart-canvas">
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="overflow-visible select-none"
        >
          <defs>
            {/* Вертикальный мягкий градиент заливки под кривой */}
            <linearGradient id={gradAreaId} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--lime-2)" stopOpacity="0.42" />
              <stop offset="45%" stopColor="var(--lime-1)" stopOpacity="0.18" />
              <stop offset="100%" stopColor="var(--lime-1)" stopOpacity="0.01" />
            </linearGradient>

            {/* Переливающийся вдоль графика градиент линии */}
            <linearGradient id={gradLineId} x1="0%" y1="0%" x2="200%" y2="0%">
              <stop offset="0%" stopColor="var(--lime-1)" />
              <stop offset="52%" stopColor="var(--lime-mid)" />
              <stop offset="100%" stopColor="var(--lime-2)" />
              <animateTransform
                attributeName="gradientTransform"
                type="translate"
                from="0 0"
                to="-0.5 0"
                dur="4.2s"
                repeatCount="indefinite"
              />
            </linearGradient>

            <filter id={glowFilterId} x="-15%" y="-30%" width="130%" height="160%">
              <feDropShadow dx="0" dy="2" stdDeviation="3.5" floodColor="var(--lime-1)" floodOpacity="0.55" />
            </filter>
          </defs>

          {/* Мягкие ориентирные линии шкалы Y */}
          <line
            x1={padLeft}
            y1={padTop}
            x2={width - padRight}
            y2={padTop}
            stroke="var(--glass-border)"
            strokeWidth="1"
          />
          <line
            x1={padLeft}
            y1={chart.yBottom}
            x2={width - padRight}
            y2={chart.yBottom}
            stroke="var(--glass-border)"
            strokeWidth="1"
          />

          {/* Шкала веса слева (верх и низ) */}
          <text x={padLeft - 6} y={padTop + 4} textAnchor="end" fill="var(--text-muted)" fontSize="9.5" className="mono">
            {chart.maxW.toFixed(0)}
          </text>
          <text
            x={padLeft - 6}
            y={chart.yBottom + 3}
            textAnchor="end"
            fill="var(--text-muted)"
            fontSize="9.5"
            className="mono"
          >
            {chart.minW.toFixed(0)}
          </text>

          {/* Пунктирный уровень цели */}
          <line
            x1={padLeft}
            y1={chart.yGoal}
            x2={width - padRight}
            y2={chart.yGoal}
            stroke="var(--accent-1)"
            strokeWidth="1.4"
            strokeDasharray="5 4"
            strokeOpacity="0.78"
          />

          {/* Заливка с градиентом от светлого сверху к прозрачному/темному снизу */}
          {chart.areaPath && <path d={chart.areaPath} fill={`url(#${gradAreaId})`} />}

          {/* Вертикальный курсор активной точки */}
          <line
            className="weight-chart-cursor"
            x1={activeCoord.x}
            y1={padTop}
            x2={activeCoord.x}
            y2={chart.yBottom}
            stroke="var(--lime-1)"
            strokeWidth="1.2"
            strokeDasharray="3 3"
            strokeOpacity="0.75"
          />

          {/* Основная плавная переливающаяся кривая */}
          {chart.coords.length >= 2 ? (
            <path
              d={chart.linePath}
              fill="none"
              stroke={`url(#${gradLineId})`}
              strokeWidth={isCompact ? 2.8 : 3.2}
              strokeLinecap="round"
              strokeLinejoin="round"
              filter={`url(#${glowFilterId})`}
            />
          ) : (
            <line
              x1={padLeft}
              y1={activeCoord.y}
              x2={width - padRight}
              y2={activeCoord.y}
              stroke={`url(#${gradLineId})`}
              strokeWidth={2.5}
              strokeDasharray="4 3"
              strokeOpacity="0.65"
            />
          )}

          {/* Интерактивные узлы всех замеров */}
          {chart.coords.map((c) => {
            const isSelected = c.idx === safeIdx
            const stepHitW = Math.max(22, chart.plotW / Math.max(1, chart.coords.length))
            return (
              <g
                key={`${c.pt.date}-${c.idx}`}
                className="weight-chart-point"
                tabIndex={0}
                aria-label={`${formatShortDateRu(c.pt.date, c.pt.time)}, ${c.pt.weightKg} кг`}
                onFocus={() => setActiveIdx(c.idx)}
                onMouseEnter={() => setActiveIdx(c.idx)}
                onClick={() => setActiveIdx(c.idx)}
              >
                {/* Широкая невидимая зона для удобного нажатия пальцем на телефоне */}
                <rect
                  x={c.x - stepHitW / 2}
                  y={padTop - 8}
                  width={stepHitW}
                  height={chart.yBottom - padTop + 20}
                  fill="transparent"
                />
                {isSelected && (
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={isCompact ? 8 : 9}
                    fill="var(--lime-1)"
                    opacity="0.24"
                    className="weight-pulse-ring"
                  />
                )}
                <circle
                  className="weight-chart-marker"
                  cx={c.x}
                  cy={c.y}
                  r={isSelected ? (isCompact ? 4.5 : 5.2) : isCompact ? 3.0 : 3.5}
                  fill={isSelected ? '#FFFFFF' : 'var(--bg-canvas)'}
                  stroke={isSelected ? 'var(--lime-1)' : 'var(--lime-2)'}
                  strokeWidth={isSelected ? 2.4 : 2}
                />
              </g>
            )
          })}

          {/* Подпись первой и последней даты снизу */}
          {chart.coords.length >= 2 && (
            <>
              <text
                x={chart.coords[0].x}
                y={height - 3}
                textAnchor="start"
                fill="var(--text-muted)"
                fontSize="9"
                className="mono"
              >
                {formatShortDateRu(chart.coords[0].pt.date)}
              </text>
              <text
                x={chart.coords[chart.coords.length - 1].x}
                y={height - 3}
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize="9"
                className="mono"
              >
                {formatShortDateRu(chart.coords[chart.coords.length - 1].pt.date)}
              </text>
            </>
          )}

        </svg>
      </div>
      <div className="weight-chart-goal">
        <span aria-hidden="true" />
        Цель {targetWeightKg} кг
      </div>
    </div>
  )
}
