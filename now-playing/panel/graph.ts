// Motor de gráficos en canvas nítido (devicePixelRatio), sin requestAnimationFrame permanente.
// Lee TODOS los colores desde variables CSS del tema activo (`data-theme` en `<html>`).
// Soporta estilos Área / Línea / Barras, color Por métrica / Un acento / Según uso,
// huecos largos, estabilización de escala y lectura interactiva al pasar el mouse.
import type { GraphColorMode, GraphStyle } from '../src/core/prefs.ts'

export type ChartPoint = { ts: number; value: number } | null

export type ChartSeries = {
  points: readonly ChartPoint[]
  colorVar: string
  secondary?: boolean
  label?: string
}

export type ChartDrawOptions = {
  series: readonly ChartSeries[]
  style: GraphStyle
  colorMode: GraphColorMode
  /** Techo fijo (ej. 100 para porcentajes). Si se omite, calcula techo estable automático. */
  maxFixed?: number
  /** Clave para estabilizar techo automático sin temblor entre ticks. */
  scaleKey?: string
  guides?: boolean
  compact?: boolean
  /** Etiquetas discretas de escala Y y ventana temporal (usadas en vista de detalle). */
  scaleLabels?: {
    format: (value: number) => string
    windowLabel?: string
  }
  /** Posición X del puntero en px CSS para mostrar el valor en ese instante. */
  hoverX?: number | null
}

export type ChartHoverHit = {
  index: number
  ts: number
  values: Array<number | null>
  x: number
}

const stableCeilings = new Map<string, number>()

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function withAlpha(color: string, alpha: number): string {
  const c = color.trim()
  if (!c) return `rgba(128, 128, 128, ${alpha})`
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)
  if (hex) {
    let raw = hex[1]!
    if (raw.length === 3) raw = raw[0]! + raw[0]! + raw[1]! + raw[1]! + raw[2]! + raw[2]!
    const n = parseInt(raw, 16)
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i.exec(c)
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`
  }
  // Compatible con oklch(), hsl(), lab() y cualquier color CSS moderno soportado por Chromium/Canvas2D.
  const pct = Math.round(Math.min(1, Math.max(0, alpha)) * 1000) / 10
  return `color-mix(in srgb, ${c} ${pct}%, transparent)`
}

/** Escala automática escalonada con decaimiento suave para evitar temblor visual. */
function resolveScaleMax(series: readonly ChartSeries[], maxFixed?: number, scaleKey?: string): number {
  if (typeof maxFixed === 'number' && maxFixed > 0) return maxFixed
  let peak = 0
  for (const s of series) {
    for (const p of s.points) {
      if (p && p.value > peak) peak = p.value
    }
  }
  const target = niceCeiling(peak)
  if (!scaleKey) return target
  const prev = stableCeilings.get(scaleKey)
  if (prev === undefined || target > prev) {
    stableCeilings.set(scaleKey, target)
    return target
  }
  // Baja gradualmente solo si el pico cayó bastante por debajo del techo previo.
  const decayed = target < prev * 0.45 ? niceCeiling(prev * 0.6) : prev
  stableCeilings.set(scaleKey, Math.max(target, decayed))
  return stableCeilings.get(scaleKey)!
}

function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 1024) return 1024
  const exp = Math.pow(2, Math.floor(Math.log2(value)))
  if (value <= exp * 1.25) return exp * 1.25
  if (value <= exp * 1.5) return exp * 1.5
  return exp * 2
}

function resolveColor(series: ChartSeries, colorMode: GraphColorMode, latestPct: number): string {
  if (colorMode === 'accent') {
    return series.secondary ? cssVar('--c-accent-2') || cssVar('--muted') : cssVar('--c-accent')
  }
  if (colorMode === 'usage') {
    if (latestPct >= 85) return cssVar('--c-danger')
    if (latestPct >= 60) return cssVar('--c-warn')
    return cssVar('--c-ok')
  }
  return cssVar(series.colorVar) || cssVar('--c-accent')
}

function buildRuns(
  points: readonly ChartPoint[],
  w: number,
  h: number,
  padTop: number,
  padBot: number,
  maxVal: number
): Array<Array<{ x: number; y: number; idx: number; ts: number; val: number }>> {
  // Ventana mínima de 30 puntos alineada a la derecha para evitar estiramiento brusco al arrancar.
  const slots = Math.max(30, points.length)
  const dx = w / (slots - 1)
  const offset = slots - points.length
  const usableH = Math.max(4, h - padTop - padBot)
  const runs: Array<Array<{ x: number; y: number; idx: number; ts: number; val: number }>> = []
  let current: Array<{ x: number; y: number; idx: number; ts: number; val: number }> | null = null

  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]
    if (!pt || !Number.isFinite(pt.value)) {
      current = null
      continue
    }
    const slotIdx = offset + i
    const x = slotIdx * dx
    const ratio = Math.min(1, Math.max(0, pt.value / maxVal))
    const y = padTop + usableH * (1 - ratio)
    if (!current) {
      current = []
      runs.push(current)
    }
    current.push({ x, y, idx: slotIdx, ts: pt.ts, val: pt.value })
  }
  return runs
}

function traceSmoothRun(
  ctx: CanvasRenderingContext2D,
  run: readonly { x: number; y: number }[]
): void {
  if (run.length === 0) return
  ctx.moveTo(run[0]!.x, run[0]!.y)
  if (run.length === 1) {
    ctx.lineTo(run[0]!.x + 0.5, run[0]!.y)
    return
  }
  for (let i = 1; i < run.length - 1; i += 1) {
    const cur = run[i]!
    const next = run[i + 1]!
    const mx = (cur.x + next.x) / 2
    const my = (cur.y + next.y) / 2
    ctx.quadraticCurveTo(cur.x, cur.y, mx, my)
  }
  const last = run[run.length - 1]!
  ctx.lineTo(last.x, last.y)
}

export function drawChart(canvas: HTMLCanvasElement, opts: ChartDrawOptions): ChartHoverHit | null {
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (w < 8 || h < 8) return null

  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const pw = Math.round(w * dpr)
  const ph = Math.round(h * dpr)
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw
    canvas.height = ph
  }

  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const gridColor = cssVar('--c-grid')
  const bgColor = cssVar('--surface') || cssVar('--bg')
  const fgColor = cssVar('--fg')
  const padTop = opts.compact ? 2 : 4
  const padBot = opts.compact ? 1 : 2

  // Guías horizontales muy tenues
  if (opts.guides !== false && !opts.compact && gridColor) {
    ctx.save()
    ctx.strokeStyle = gridColor
    ctx.lineWidth = 1
    ctx.setLineDash([2, 3])
    const lines = h >= 90 ? [0.25, 0.5, 0.75] : [0.5]
    for (const f of lines) {
      const y = Math.round(padTop + (h - padTop - padBot) * f) + 0.5
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }
    ctx.restore()
  }

  const primaryPoints = opts.series[0]?.points ?? []
  const hasAnyPoint = opts.series.some((s) => s.points.some((p) => p !== null && Number.isFinite(p.value)))
  const maxVal = resolveScaleMax(opts.series, opts.maxFixed, opts.scaleKey)

  // Etiquetas sutiles de escala Y y ventana temporal en vista de detalle.
  const paintScaleLabels = () => {
    if (!opts.scaleLabels || opts.compact || h < 70) return
    const mutedColor = cssVar('--muted') || fgColor
    const fontFamily = cssVar('--font-num') || 'system-ui, sans-serif'
    const drawTxt = (txt: string, x: number, y: number) => {
      ctx.lineWidth = 3
      ctx.lineJoin = 'round'
      ctx.strokeStyle = withAlpha(bgColor, 0.85)
      ctx.strokeText(txt, x, y)
      ctx.fillText(txt, x, y)
    }
    ctx.save()
    ctx.font = `500 10px ${fontFamily}`
    ctx.fillStyle = withAlpha(mutedColor, 0.78)
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    drawTxt(opts.scaleLabels.format(maxVal), 2, padTop)
    if (h >= 90) {
      const midY = Math.round(padTop + (h - padTop - padBot) * 0.5)
      drawTxt(opts.scaleLabels.format(maxVal / 2), 2, midY + 3)
    }
    if (opts.scaleLabels.windowLabel) {
      ctx.textAlign = 'right'
      ctx.textBaseline = 'bottom'
      drawTxt(opts.scaleLabels.windowLabel, w - 2, h - padBot)
    }
    ctx.restore()
  }

  if (!hasAnyPoint || primaryPoints.length === 0) {
    paintScaleLabels()
    return null
  }

  // Dibujar cada serie (la secundaria primero si existe, para que la principal quede arriba)
  const order = opts.series.length > 1 ? [1, 0] : [0]
  const resolvedColors: string[] = []
  for (let sIdx = 0; sIdx < opts.series.length; sIdx += 1) {
    const s = opts.series[sIdx]!
    let latestVal = 0
    for (let i = s.points.length - 1; i >= 0; i -= 1) {
      const pt = s.points[i]
      if (pt && Number.isFinite(pt.value)) {
        latestVal = pt.value
        break
      }
    }
    const latestPct = maxVal > 0 ? (latestVal / maxVal) * 100 : 0
    resolvedColors[sIdx] = resolveColor(s, opts.colorMode, latestPct)
  }

  for (const sIdx of order) {
    const s = opts.series[sIdx]
    if (!s) continue
    const color = resolvedColors[sIdx]!
    const runs = buildRuns(s.points, w, h, padTop, padBot, maxVal)
    if (runs.length === 0) continue

    if (opts.style === 'bars') {
      const slots = Math.max(30, s.points.length)
      const step = w / slots
      const barW = Math.max(1.4, step * (opts.series.length > 1 ? 0.42 : 0.68))
      const offsetX = opts.series.length > 1 ? (sIdx === 0 ? 0 : barW * 0.9) : 0
      const baseH = h - padBot
      ctx.fillStyle = withAlpha(color, s.secondary ? 0.55 : 0.82)
      for (const run of runs) {
        for (const p of run) {
          const bh = Math.max(1, baseH - p.y)
          const bx = Math.max(0, Math.min(w - barW, p.idx * step + offsetX))
          ctx.fillRect(bx, baseH - bh, barW, bh)
        }
      }
      continue
    }

    if (opts.style === 'area') {
      const grad = ctx.createLinearGradient(0, padTop, 0, h)
      grad.addColorStop(0, withAlpha(color, s.secondary ? 0.16 : opts.compact ? 0.24 : 0.28))
      grad.addColorStop(1, withAlpha(color, 0))
      ctx.beginPath()
      for (const run of runs) {
        if (run.length < 2) continue
        traceSmoothRun(ctx, run)
        ctx.lineTo(run[run.length - 1]!.x, h)
        ctx.lineTo(run[0]!.x, h)
        ctx.closePath()
      }
      ctx.fillStyle = grad
      ctx.fill()
    }

    ctx.beginPath()
    for (const run of runs) {
      traceSmoothRun(ctx, run)
    }
    ctx.strokeStyle = color
    ctx.lineWidth = opts.compact ? 1.3 : s.secondary ? 1.35 : 1.65
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.stroke()

    // Si un segmento tiene un solo punto válido (primera lectura real tras hueco), dibujar un punto discreto.
    for (const run of runs) {
      if (run.length === 1) {
        ctx.beginPath()
        ctx.arc(run[0]!.x, run[0]!.y, opts.compact ? 1.4 : 2, 0, Math.PI * 2)
        ctx.fillStyle = color
        ctx.fill()
      }
    }
  }

  paintScaleLabels()

  // Inspección interactiva al pasar el mouse
  if (typeof opts.hoverX === 'number' && Number.isFinite(opts.hoverX) && !opts.compact) {
    const n = primaryPoints.length
    const slots = Math.max(30, n)
    const offset = slots - n
    const clampedX = Math.max(0, Math.min(w, opts.hoverX))
    const slotIdx = Math.max(0, Math.min(slots - 1, Math.round((clampedX / w) * (slots - 1))))
    const idx = slotIdx - offset
    if (idx < 0 || idx >= n) return null
    const snapX = (slotIdx / (slots - 1)) * w
    const lineX = Math.max(0.5, Math.min(w - 0.5, Math.round(snapX) + 0.5))

    ctx.save()
    ctx.beginPath()
    ctx.moveTo(lineX, 0)
    ctx.lineTo(lineX, h)
    ctx.strokeStyle = withAlpha(fgColor, 0.35)
    ctx.lineWidth = 1
    ctx.stroke()

    let ts = 0
    const values: Array<number | null> = []
    const usableH = Math.max(4, h - padTop - padBot)
    for (let sIdx = 0; sIdx < opts.series.length; sIdx += 1) {
      const pt = opts.series[sIdx]!.points[idx] ?? null
      if (pt && Number.isFinite(pt.value)) {
        if (!ts) ts = pt.ts
        values.push(pt.value)
        const ratio = Math.min(1, Math.max(0, pt.value / maxVal))
        const py = padTop + usableH * (1 - ratio)
        ctx.beginPath()
        ctx.arc(snapX, py, 4, 0, Math.PI * 2)
        ctx.fillStyle = bgColor
        ctx.fill()
        ctx.beginPath()
        ctx.arc(snapX, py, 2.6, 0, Math.PI * 2)
        ctx.fillStyle = resolvedColors[sIdx]!
        ctx.fill()
      } else {
        values.push(null)
      }
    }
    ctx.restore()

    if (ts > 0) {
      return { index: idx, ts, values, x: snapX }
    }
  }

  return null
}
