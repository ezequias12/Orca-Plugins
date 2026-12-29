// Módulo de Sistema: modo detallado (grilla de tarjetas que llena el alto), modo compacto
// (fila baja con mini gráficos) y vista de detalle al tocar cualquier tarjeta.
// Todos los nombres de procesos y valores se escriben con textContent.
import type { ControlCenterPrefs } from '../src/core/prefs.ts'
import { formatBytes, formatDecimal, formatGbPair, formatRate, formatRateShort } from '../src/system/metrics.ts'
import type { GpuSnapshot, HistorySample, ProcessGroup, SystemSnapshot } from '../src/system/model.ts'
import { seriesWithGaps } from '../src/system/ring.ts'
import { drawChart, type ChartPoint, type ChartSeries } from './graph.ts'
import { formatAgo, type MetricDetailId } from './view.ts'

function formatGpuMemoryCard(gpu: GpuSnapshot | null): string {
  if (!gpu) return 'Memoria –'
  if (gpu.memKind === 'shared') return `Compartida ${formatBytes(gpu.memUsedBytes)}`
  if (gpu.memTotalBytes != null && gpu.memTotalBytes > 0) {
    return `VRAM ${formatGbPair(gpu.memUsedBytes, gpu.memTotalBytes)}`
  }
  return `VRAM ${formatBytes(gpu.memUsedBytes)}`
}

export type SystemCallbacks = {
  onToggleExpand: () => void
  onDetailChange: (detail: MetricDetailId | null) => void
}

/** Mientras se arrastra el divisor alcanza con ~15 redibujos por segundo: el canvas se estira entre medio. */
const RESIZE_REDRAW_MS = 66

type HoverState = { x: number } | null

export class SystemView {
  private readonly root: HTMLElement
  private readonly cb: SystemCallbacks
  private snapshot: SystemSnapshot | null = null
  private prefs: ControlCenterPrefs | null = null
  private mode: 'hidden' | 'compact' | 'detailed' = 'detailed'
  private canToggleSize = true
  private detail: MetricDetailId | null = null
  private procSort: 'cpu' | 'mem' = 'cpu'
  private readonly hoverMap = new Map<string, HoverState>()
  private readonly ro: ResizeObserver
  private resizing = false
  private lastResizeDraw = 0

  constructor(root: HTMLElement, cb: SystemCallbacks) {
    this.root = root
    this.cb = cb
    this.ro = new ResizeObserver(() => {
      if (this.resizing) {
        const now = performance.now()
        if (now - this.lastResizeDraw < RESIZE_REDRAW_MS) return
        this.lastResizeDraw = now
      }
      this.redrawCanvases()
    })
    this.ro.observe(this.root)
    this.bindEvents()
  }

  get activeDetail(): MetricDetailId | null {
    return this.detail
  }

  openDetail(metric: MetricDetailId | null): void {
    if (this.detail === metric) return
    this.detail = metric
    this.hoverMap.clear()
    this.cb.onDetailChange(this.detail)
    this.render()
  }

  setState(params: {
    snapshot: SystemSnapshot | null
    prefs: ControlCenterPrefs
    mode: 'hidden' | 'compact' | 'detailed'
    canToggleSize: boolean
  }): void {
    this.snapshot = params.snapshot
    this.prefs = params.prefs
    this.mode = params.mode
    this.canToggleSize = params.canToggleSize
    if (this.mode === 'hidden') this.detail = null
    this.render()
  }

  setResizing(on: boolean): void {
    if (this.resizing === on) return
    this.resizing = on
    if (!on) this.redrawCanvases()
  }

  redrawCanvases(): void {
    if (this.mode === 'hidden' || !this.prefs) return
    if (this.detail) {
      this.drawDetailCanvas()
    } else if (this.mode === 'compact') {
      this.drawCompactCanvases()
    } else {
      this.drawDetailedCanvases()
    }
  }

  dispose(): void {
    this.ro.disconnect()
  }

  private q<T extends HTMLElement = HTMLElement>(sel: string): T | null {
    return this.root.querySelector<T>(sel)
  }

  private setText(sel: string, text: string): void {
    const node = this.q(sel)
    if (node && node.textContent !== text) node.textContent = text
  }

  private gapMs(): number {
    const intervalMs = (this.snapshot?.intervalSec ?? 2) * 1000
    return Math.max(intervalMs * 3.5, 10_000)
  }

  private seriesOf(pick: (s: HistorySample) => number | null): ChartPoint[] {
    const hist = this.snapshot?.history ?? []
    const gapped = seriesWithGaps(hist, pick, this.gapMs())
    return gapped.map((item) => (item && item.value !== null ? { ts: item.ts, value: item.value } : null))
  }

  private render(): void {
    this.root.hidden = this.mode === 'hidden'
    this.root.dataset.mode = this.detail ? 'detail' : this.mode
    if (this.mode === 'hidden' || !this.prefs) return

    const gridWrap = this.q('#sys-detailed')!
    const compactWrap = this.q('#sys-compact')!
    const detailWrap = this.q('#sys-detail-view')!
    const loadingEl = this.q('#sys-loading')!

    gridWrap.hidden = true
    compactWrap.hidden = true
    detailWrap.hidden = true
    loadingEl.hidden = true

    // Si la tarjeta del detalle abierto dejó de existir o se desactivó, volver a la grilla.
    if (this.detail && !this.isMetricAvailable(this.detail)) {
      this.detail = null
      this.cb.onDetailChange(null)
    }

    const toggleBtns = this.root.querySelectorAll<HTMLButtonElement>('[data-sys-toggle-size]')
    for (let i = 0; i < toggleBtns.length; i += 1) {
      toggleBtns[i]!.hidden = !this.canToggleSize
    }

    if (this.detail) {
      detailWrap.hidden = false
      this.renderDetailView()
    } else if (this.mode === 'compact') {
      compactWrap.hidden = false
      this.renderCompactView()
    } else {
      gridWrap.hidden = false
      this.renderDetailedView()
    }
  }

  private isMetricAvailable(id: MetricDetailId): boolean {
    if (!this.prefs) return false
    const c = this.prefs.system.cards
    const sup = this.snapshot?.support
    if (id === 'cpu') return c.cpu
    if (id === 'memory') return c.memory
    if (id === 'gpu') return c.gpu && sup?.gpu !== 'unsupported'
    if (id === 'network') return c.network && sup?.network !== 'unsupported'
    if (id === 'disk') return c.disk && (sup?.diskIo !== 'unsupported' || Boolean(this.snapshot?.disk?.space) || !this.snapshot)
    if (id === 'processes') return c.processes && sup?.processes !== 'unsupported'
    return false
  }

  private windowLabel(): string {
    const totalSec = 60 * (this.snapshot?.intervalSec ?? this.prefs?.system.intervalSec ?? 2)
    return totalSec <= 90 ? `${totalSec} s` : `${Math.round(totalSec / 60)} min`
  }

  // ---------------------------------------------------------------------------
  // Grilla detallada (todas las tarjetas habilitadas en su lugar desde el cuadro 0)
  // ---------------------------------------------------------------------------

  private renderDetailedView(): void {
    const snap = this.snapshot
    const cards = this.prefs!.system.cards
    const sup = snap?.support

    // Una tarjeta solo desaparece si está deshabilitada o si el helper confirmó sin soporte.
    const showCpu = cards.cpu
    const showMem = cards.memory
    const showGpu = cards.gpu && sup?.gpu !== 'unsupported'
    const showNet = cards.network && sup?.network !== 'unsupported'
    const showDiskIo = sup?.diskIo !== 'unsupported'
    const showDisk = cards.disk && (showDiskIo || Boolean(snap?.disk?.space) || !snap)
    const showProcs = cards.processes && sup?.processes !== 'unsupported'

    const cpuCard = this.q('#card-cpu')!
    const memCard = this.q('#card-memory')!
    const gpuCard = this.q('#card-gpu')!
    const netCard = this.q('#card-network')!
    const diskCard = this.q('#card-disk')!
    const procCard = this.q('#card-processes')!

    cpuCard.hidden = !showCpu
    memCard.hidden = !showMem
    gpuCard.hidden = !showGpu
    netCard.hidden = !showNet
    diskCard.hidden = !showDisk
    procCard.hidden = !showProcs

    // Si hay una cantidad impar de tarjetas medias (Mem/GPU/Red/Disco), la última ocupa 2 columnas
    // para que nunca quede un hueco vacío en la grilla.
    const halfCards = [memCard, gpuCard, netCard, diskCard].filter((el) => !el.hidden)
    for (const el of [memCard, gpuCard, netCard, diskCard]) el.classList.remove('span-full')
    if (halfCards.length % 2 === 1) {
      halfCards[halfCards.length - 1]!.classList.add('span-full')
    }

    const halfGrid = this.q('#sys-half-grid')!
    halfGrid.hidden = halfCards.length === 0

    // Si todas las tarjetas de sistema están ocultas, mostrar aviso discreto.
    const noneVisible = !showCpu && halfCards.length === 0 && !showProcs
    this.q('#sys-no-cards')!.hidden = !noneVisible

    // Aviso discreto solo cuando corre en modo respaldo PowerShell y falta algún sensor.
    const fbNote = this.q('#sys-fallback-note')
    if (fbNote) {
      const notice = snap?.fallbackNotice?.trim() || ''
      fbNote.hidden = !notice
      if (fbNote.textContent !== notice) fbNote.textContent = notice
    }

    // CPU
    if (showCpu) {
      const cpu = snap?.cpu ?? null
      this.setText('#val-cpu', cpu && cpu.total !== null ? `${Math.round(cpu.total)}%` : '–')
      this.setText('#sub-cpu', cpu && cpu.count > 0 ? `${cpu.count} ${cpu.count === 1 ? 'núcleo' : 'núcleos'}` : '')
      this.renderCoreMiniBars(cpu && cpu.cores.length > 0 ? cpu.cores : [null, null, null, null, null, null, null, null])
    }

    // Memoria
    if (showMem) {
      const mem = snap?.memory ?? null
      this.setText('#val-mem', mem ? formatGbPair(mem.usedBytes, mem.totalBytes) : '–')
      this.setText('#pct-mem', mem ? `${Math.round(mem.percent)}%` : '')
      const fill = this.q<HTMLElement>('#bar-mem')
      if (fill) fill.style.width = mem ? `${Math.min(100, Math.max(0, mem.percent)).toFixed(1)}%` : '0%'
    }

    // GPU
    if (showGpu) {
      const gpu = snap?.gpu ?? null
      this.setText('#val-gpu', gpu ? `${Math.round(gpu.util)}%` : '–')
      this.setText('#temp-gpu', gpu && gpu.tempC != null ? `${Math.round(gpu.tempC)} °C` : '')
      this.setText('#sub-gpu', formatGpuMemoryCard(gpu))
    }

    // Red
    if (showNet) {
      const net = snap?.network ?? null
      this.setText('#val-net-rx', net && net.rxBps !== null ? `↓ ${formatRate(net.rxBps)}` : '↓ –')
      this.setText('#val-net-tx', net && net.txBps !== null ? `↑ ${formatRate(net.txBps)}` : '↑ –')
    }

    // Disco
    if (showDisk) {
      const disk = snap?.disk ?? null
      const ioRow = this.q('#disk-io-row')!
      ioRow.hidden = !showDiskIo
      if (showDiskIo) {
        this.setText('#val-disk-r', disk && disk.readBps !== null ? `L ${formatRate(disk.readBps)}` : 'L –')
        this.setText('#val-disk-w', disk && disk.writeBps !== null ? `E ${formatRate(disk.writeBps)}` : 'E –')
      }
      const spaceWrap = this.q('#disk-space-wrap')!
      const space = disk?.space ?? null
      spaceWrap.hidden = Boolean(snap && !space && !showDiskIo)
      if (space) {
        this.setText('#val-disk-space', `${space.mount} ${formatGbPair(space.usedBytes, space.totalBytes)}`)
        this.setText('#pct-disk-space', `${Math.round(space.percent)}%`)
        const pctEl = this.q<HTMLElement>('#pct-disk-space')
        if (pctEl) {
          pctEl.dataset.level = space.percent >= 92 ? 'danger' : space.percent >= 85 ? 'warn' : 'ok'
        }
        const bar = this.q<HTMLElement>('#bar-disk-space')
        if (bar) {
          bar.style.width = `${Math.min(100, Math.max(0, space.percent)).toFixed(1)}%`
          bar.className =
            space.percent >= 92 ? 'fill-danger' : space.percent >= 85 ? 'fill-warn' : 'fill-disk'
        }
      } else {
        this.setText('#val-disk-space', 'Espacio –')
        this.setText('#pct-disk-space', '')
        const pctEl = this.q<HTMLElement>('#pct-disk-space')
        if (pctEl) pctEl.dataset.level = 'ok'
        const bar = this.q<HTMLElement>('#bar-disk-space')
        if (bar) {
          bar.style.width = '0%'
          bar.className = 'fill-disk'
        }
      }
      this.q('#disk-chart-wrap')!.hidden = !showDiskIo
    }

    // Procesos (top 5, mantiene 5 filas fijas desde el cuadro 0 para evitar saltos)
    if (showProcs) {
      const list = snap && snap.hasProcesses ? (this.procSort === 'cpu' ? snap.processesByCpu : snap.processesByMem) : []
      const container = this.q('#proc-list')!
      if (list.length > 0) {
        this.renderProcessRows(container, list.slice(0, 5), this.procSort)
      } else {
        this.renderProcessPlaceholders(container, 5, this.procSort)
      }
      this.syncProcSortButtons()
    }

    this.drawDetailedCanvases()
  }

  private renderCoreMiniBars(cores: readonly (number | null)[]): void {
    const wrap = this.q('#cpu-core-bars')
    if (!wrap) return
    wrap.dataset.cores = cores.length > 24 ? 'dense' : cores.length >= 12 ? 'many' : 'normal'
    while (wrap.children.length > cores.length) wrap.lastElementChild?.remove()
    while (wrap.children.length < cores.length) {
      const col = document.createElement('div')
      col.className = 'core-col'
      const fill = document.createElement('i')
      col.append(fill)
      wrap.append(col)
    }
    for (let i = 0; i < cores.length; i += 1) {
      const raw = cores[i]
      const col = wrap.children[i] as HTMLElement
      const fill = col.firstElementChild as HTMLElement
      if (raw === null || raw === undefined) {
        col.dataset.empty = 'true'
        col.dataset.level = 'ok'
        col.title = `Núcleo ${i + 1}: –`
        fill.style.height = '0%'
      } else {
        const pct = Math.min(100, Math.max(0, raw))
        col.dataset.empty = 'false'
        col.dataset.level = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : 'ok'
        col.title = `Núcleo ${i + 1}: ${Math.round(pct)}%`
        fill.style.height = `${pct.toFixed(0)}%`
      }
    }
  }

  private renderProcessPlaceholders(container: HTMLElement, count: number, sortCol: 'cpu' | 'mem'): void {
    container.dataset.sort = sortCol
    const frag = document.createDocumentFragment()
    for (let i = 0; i < count; i += 1) {
      const row = document.createElement('div')
      row.className = 'proc-row is-pending'
      const nameWrap = document.createElement('span')
      nameWrap.className = 'proc-name'
      const nameTxt = document.createElement('span')
      nameTxt.className = 'proc-title mut'
      nameTxt.textContent = '–'
      nameWrap.append(nameTxt)
      const cpuEl = document.createElement('span')
      cpuEl.className = 'proc-cpu num'
      cpuEl.textContent = '–'
      const memEl = document.createElement('span')
      memEl.className = 'proc-mem num'
      memEl.textContent = '–'
      row.append(nameWrap, cpuEl, memEl)
      frag.append(row)
    }
    container.replaceChildren(frag)
  }

  private renderProcessRows(container: HTMLElement, rows: readonly ProcessGroup[], sortCol: 'cpu' | 'mem'): void {
    container.dataset.sort = sortCol
    const frag = document.createDocumentFragment()
    for (const proc of rows) {
      const row = document.createElement('div')
      row.className = 'proc-row'

      const nameWrap = document.createElement('span')
      nameWrap.className = 'proc-name'
      const nameTxt = document.createElement('span')
      nameTxt.className = 'proc-title'
      nameTxt.textContent = proc.name
      nameTxt.title = proc.name
      nameWrap.append(nameTxt)
      if (proc.count > 1) {
        const cnt = document.createElement('span')
        cnt.className = 'proc-count'
        cnt.textContent = `×${proc.count}`
        nameWrap.append(cnt)
      }

      const cpuEl = document.createElement('span')
      cpuEl.className = 'proc-cpu num'
      cpuEl.textContent = proc.cpu !== null ? `${formatDecimal(proc.cpu, 1)}%` : '–'

      const memEl = document.createElement('span')
      memEl.className = 'proc-mem num'
      memEl.textContent = formatBytes(proc.memBytes)

      row.append(nameWrap, cpuEl, memEl)
      frag.append(row)
    }
    container.replaceChildren(frag)
  }

  private syncProcSortButtons(): void {
    const btns = this.root.querySelectorAll<HTMLButtonElement>('[data-proc-sort]')
    for (let i = 0; i < btns.length; i += 1) {
      const btn = btns[i]!
      const on = btn.dataset.procSort === this.procSort
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', String(on))
    }
  }

  private drawDetailedCanvases(): void {
    if (!this.prefs) return
    const { graphStyle: style, graphColor: colorMode } = this.prefs.appearance
    const now = this.snapshot?.updatedAt ?? Date.now()
    const sup = this.snapshot?.support

    this.paintInteractive('cpu', '#cv-cpu', '#tip-cpu', {
      series: [{ points: this.seriesOf((s) => s.cpu), colorVar: '--c-cpu' }],
      style,
      colorMode,
      maxFixed: 100
    }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)

    this.paintInteractive('memory', '#cv-mem', '#tip-mem', {
      series: [{ points: this.seriesOf((s) => s.mem), colorVar: '--c-mem' }],
      style,
      colorMode,
      maxFixed: 100
    }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)

    if (this.prefs.system.cards.gpu && sup?.gpu !== 'unsupported') {
      this.paintInteractive('gpu', '#cv-gpu', '#tip-gpu', {
        series: [{ points: this.seriesOf((s) => s.gpu), colorVar: '--c-gpu' }],
        style,
        colorMode,
        maxFixed: 100
      }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)
    }

    if (this.prefs.system.cards.network && sup?.network !== 'unsupported') {
      this.paintInteractive('network', '#cv-net', '#tip-net', {
        series: [
          { points: this.seriesOf((s) => s.netRx), colorVar: '--c-net-down' },
          { points: this.seriesOf((s) => s.netTx), colorVar: '--c-net-up', secondary: true }
        ],
        style,
        colorMode,
        scaleKey: 'net'
      }, (hit) => `↓${hit.values[0] != null ? formatRate(hit.values[0]) : '–'} · ↑${hit.values[1] != null ? formatRate(hit.values[1]) : '–'}`)
    }

    if (this.prefs.system.cards.disk && sup?.diskIo !== 'unsupported') {
      this.paintInteractive('disk', '#cv-disk', '#tip-disk', {
        series: [
          { points: this.seriesOf((s) => s.diskRead), colorVar: '--c-disk-read' },
          { points: this.seriesOf((s) => s.diskWrite), colorVar: '--c-disk-write', secondary: true }
        ],
        style,
        colorMode,
        scaleKey: 'disk'
      }, (hit) => `L ${hit.values[0] != null ? formatRate(hit.values[0]) : '–'} · E ${hit.values[1] != null ? formatRate(hit.values[1]) : '–'}`)
    }
  }

  private paintInteractive(
    key: string,
    canvasSel: string,
    tipSel: string,
    opts: {
      series: ChartSeries[]
      style: ControlCenterPrefs['appearance']['graphStyle']
      colorMode: ControlCenterPrefs['appearance']['graphColor']
      maxFixed?: number
      scaleKey?: string
      scaleLabels?: { format: (value: number) => string; windowLabel?: string }
    },
    formatTip: (hit: { ts: number; values: Array<number | null> }) => string
  ): void {
    const cv = this.q<HTMLCanvasElement>(canvasSel)
    const tip = this.q<HTMLElement>(tipSel)
    if (!cv || cv.clientWidth === 0) return
    const hover = this.hoverMap.get(key) ?? null
    const hit = drawChart(cv, { ...opts, hoverX: hover?.x ?? null })
    if (tip) {
      if (hit) {
        tip.hidden = false
        tip.textContent = formatTip(hit)
      } else {
        tip.hidden = true
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Sistema compacto (cuando música está en modo grande)
  // ---------------------------------------------------------------------------

  private renderCompactView(): void {
    const snap = this.snapshot
    const cards = this.prefs!.system.cards
    const sup = snap?.support
    const showCpu = cards.cpu
    const showMem = cards.memory
    const showGpu = cards.gpu && sup?.gpu !== 'unsupported'
    const showNet = cards.network && sup?.network !== 'unsupported'

    const scCpu = this.q('#sc-cpu')!
    const scMem = this.q('#sc-mem')!
    const scGpu = this.q('#sc-gpu')!
    const scNet = this.q('#sc-net')!
    scCpu.hidden = !showCpu
    scMem.hidden = !showMem
    scGpu.hidden = !showGpu
    scNet.hidden = !showNet

    const visibleTiles = [scCpu, scMem, scGpu, scNet].filter((el) => !el.hidden)
    for (const el of [scCpu, scMem, scGpu, scNet]) el.classList.remove('span-full')
    if (visibleTiles.length % 2 === 1) {
      visibleTiles[visibleTiles.length - 1]!.classList.add('span-full')
    }
    this.root.dataset.compactCount = String(visibleTiles.length)

    if (showCpu) {
      this.setText('#sc-val-cpu', snap?.cpu && snap.cpu.total !== null ? `${Math.round(snap.cpu.total)}%` : '–')
    }
    if (showMem) {
      this.setText('#sc-val-mem', snap?.memory ? `${Math.round(snap.memory.percent)}%` : '–')
    }
    if (showGpu) {
      this.setText('#sc-val-gpu', snap?.gpu ? `${Math.round(snap.gpu.util)}%` : '–')
    }
    if (showNet) {
      this.setText('#sc-val-net', snap?.network && snap.network.rxBps !== null ? `↓${formatRateShort(snap.network.rxBps)}` : '–')
    }

    this.drawCompactCanvases()
  }

  private drawCompactCanvases(): void {
    if (!this.prefs) return
    const { graphStyle: style, graphColor: colorMode } = this.prefs.appearance
    const sup = this.snapshot?.support
    const drawMini = (sel: string, series: ChartSeries[], maxFixed?: number, scaleKey?: string) => {
      const cv = this.q<HTMLCanvasElement>(sel)
      if (!cv || cv.clientWidth === 0) return
      drawChart(cv, { series, style, colorMode, maxFixed, scaleKey, compact: true, guides: false })
    }
    drawMini('#cv-sc-cpu', [{ points: this.seriesOf((s) => s.cpu), colorVar: '--c-cpu' }], 100)
    drawMini('#cv-sc-mem', [{ points: this.seriesOf((s) => s.mem), colorVar: '--c-mem' }], 100)
    if (sup?.gpu !== 'unsupported') {
      drawMini('#cv-sc-gpu', [{ points: this.seriesOf((s) => s.gpu), colorVar: '--c-gpu' }], 100)
    }
    if (sup?.network !== 'unsupported') {
      drawMini(
        '#cv-sc-net',
        [
          { points: this.seriesOf((s) => s.netRx), colorVar: '--c-net-down' },
          { points: this.seriesOf((s) => s.netTx), colorVar: '--c-net-up', secondary: true }
        ],
        undefined,
        'net'
      )
    }
  }

  // ---------------------------------------------------------------------------
  // Vista de detalle de una métrica
  // ---------------------------------------------------------------------------

  private renderDetailView(): void {
    const snap = this.snapshot
    const metric = this.detail!
    const sup = snap?.support
    const titles: Record<MetricDetailId, string> = {
      cpu: 'CPU',
      memory: 'Memoria',
      gpu: 'GPU',
      network: 'Red',
      disk: 'Disco',
      processes: 'Procesos'
    }
    this.setText('#detail-title', titles[metric])

    const chartBox = this.q('#detail-chart-box')!
    const coresBox = this.q('#detail-cores')!
    const statsBox = this.q('#detail-stats')!
    const procBox = this.q('#detail-procs-wrap')!

    chartBox.hidden = metric === 'processes' || (metric === 'disk' && sup?.diskIo === 'unsupported')
    coresBox.hidden = metric !== 'cpu'
    procBox.hidden = metric !== 'processes' && metric !== 'memory'
    statsBox.hidden = metric === 'processes'

    if (metric === 'cpu') {
      const cpu = snap?.cpu ?? null
      this.setText('#detail-main-val', cpu && cpu.total !== null ? `${Math.round(cpu.total)}%` : '–')
      this.renderDetailStats([
        ['Núcleos lógicos', cpu && cpu.count > 0 ? String(cpu.count) : '–'],
        ['Promedio 10 s', snap && cpu && cpu.total !== null ? `${Math.round(snap.health.cpuAvg10s)}%` : '–'],
        ['Intervalo', `${snap?.intervalSec ?? this.prefs!.system.intervalSec} s`]
      ])
      this.renderDetailCores(cpu?.cores ?? [])
    } else if (metric === 'memory') {
      const mem = snap?.memory ?? null
      const freeBytes = mem ? Math.max(0, mem.totalBytes - mem.usedBytes) : 0
      this.setText('#detail-main-val', mem ? `${Math.round(mem.percent)}%` : '–')
      this.renderDetailStats([
        ['En uso', mem ? formatBytes(mem.usedBytes) : '–'],
        ['Disponible', mem ? formatBytes(freeBytes) : '–'],
        ['Total', mem ? formatBytes(mem.totalBytes) : '–']
      ])
      this.q('#detail-proc-sort-wrap')!.hidden = true
      const procList = this.q('#detail-proc-list')!
      if (snap && snap.processesByMem.length > 0) {
        this.renderProcessRows(procList, snap.processesByMem.slice(0, 8), 'mem')
      } else {
        this.renderProcessPlaceholders(procList, 6, 'mem')
      }
    } else if (metric === 'gpu') {
      const gpu = snap?.gpu ?? null
      this.setText('#detail-main-val', gpu ? `${Math.round(gpu.util)}%` : '–')
      const rows: Array<[string, string]> = [['Modelo', gpu?.name || '–']]
      if (gpu && gpu.tempC != null) {
        rows.push(['Temperatura', `${Math.round(gpu.tempC)} °C`])
      }
      if (gpu) {
        if (gpu.memKind === 'shared') {
          rows.push(['Memoria compartida', formatBytes(gpu.memUsedBytes)])
        } else if (gpu.memTotalBytes != null && gpu.memTotalBytes > 0) {
          rows.push(['VRAM', formatGbPair(gpu.memUsedBytes, gpu.memTotalBytes)])
        } else {
          rows.push(['VRAM', formatBytes(gpu.memUsedBytes)])
        }
      } else {
        rows.push(['Memoria', '–'])
      }
      this.renderDetailStats(rows)
    } else if (metric === 'network') {
      const net = snap?.network ?? null
      this.setText('#detail-main-val', net && net.rxBps !== null ? `↓ ${formatRate(net.rxBps)}` : '↓ –')
      this.renderDetailStats([
        ['Bajada', net && net.rxBps !== null ? formatRate(net.rxBps) : '–'],
        ['Subida', net && net.txBps !== null ? formatRate(net.txBps) : '–'],
        ['Interfaces activas', net ? String(net.ifCount) : '–']
      ])
    } else if (metric === 'disk') {
      const disk = snap?.disk ?? null
      const mainVal = disk?.space
        ? `${Math.round(disk.space.percent)}%`
        : disk && disk.readBps !== null
          ? formatRate(disk.readBps)
          : '–'
      this.setText('#detail-main-val', mainVal)
      const rows: Array<[string, string]> = []
      if (sup?.diskIo !== 'unsupported') {
        rows.push(['Lectura', disk && disk.readBps !== null ? formatRate(disk.readBps) : '–'])
        rows.push(['Escritura', disk && disk.writeBps !== null ? formatRate(disk.writeBps) : '–'])
      }
      if (disk?.space) {
        rows.push([`Espacio ${disk.space.mount}`, formatGbPair(disk.space.usedBytes, disk.space.totalBytes)])
      }
      if (disk && disk.drives > 0) rows.push(['Unidades físicas', String(disk.drives)])
      this.renderDetailStats(rows)
    } else if (metric === 'processes') {
      const list = snap ? (this.procSort === 'cpu' ? snap.processesByCpu : snap.processesByMem) : []
      this.setText('#detail-main-val', list.length > 0 ? `${list.length} apps` : '–')
      this.q('#detail-proc-sort-wrap')!.hidden = false
      this.syncProcSortButtons()
      const procList = this.q('#detail-proc-list')!
      if (list.length > 0) {
        this.renderProcessRows(procList, list.slice(0, 20), this.procSort)
      } else {
        this.renderProcessPlaceholders(procList, 8, this.procSort)
      }
    }

    this.drawDetailCanvas()
  }

  private renderDetailStats(entries: readonly [string, string][]): void {
    const box = this.q('#detail-stats')!
    const frag = document.createDocumentFragment()
    for (const [k, v] of entries) {
      const row = document.createElement('div')
      row.className = 'stat-row'
      const lbl = document.createElement('span')
      lbl.className = 'stat-k'
      lbl.textContent = k
      const val = document.createElement('span')
      val.className = 'stat-v num'
      val.textContent = v
      row.append(lbl, val)
      frag.append(row)
    }
    box.replaceChildren(frag)
  }

  private renderDetailCores(cores: readonly (number | null)[]): void {
    const box = this.q('#detail-cores')!
    const frag = document.createDocumentFragment()
    for (let i = 0; i < cores.length; i += 1) {
      const raw = cores[i]
      const pct = raw !== null && raw !== undefined ? Math.min(100, Math.max(0, raw)) : null
      const row = document.createElement('div')
      row.className = 'dcore-row'
      const lbl = document.createElement('span')
      lbl.className = 'dcore-lbl num'
      lbl.textContent = `C${i + 1}`
      const bar = document.createElement('div')
      bar.className = 'meter'
      const fill = document.createElement('i')
      fill.style.width = pct !== null ? `${pct.toFixed(1)}%` : '0%'
      fill.className = pct !== null && pct >= 85 ? 'fill-danger' : pct !== null && pct >= 65 ? 'fill-warn' : 'fill-cpu'
      bar.append(fill)
      const val = document.createElement('span')
      val.className = 'dcore-val num'
      val.textContent = pct !== null ? `${Math.round(pct)}%` : '–'
      row.append(lbl, bar, val)
      frag.append(row)
    }
    box.replaceChildren(frag)
  }

  private drawDetailCanvas(): void {
    if (!this.prefs || !this.detail || this.detail === 'processes') return
    const { graphStyle: style, graphColor: colorMode } = this.prefs.appearance
    const now = this.snapshot?.updatedAt ?? Date.now()
    const winLbl = this.windowLabel()
    const pctScale = { format: (v: number) => `${Math.round(v)}%`, windowLabel: winLbl }
    const rateScale = { format: (v: number) => formatRate(v), windowLabel: winLbl }

    if (this.detail === 'cpu') {
      this.paintInteractive('detail', '#cv-detail', '#tip-detail', {
        series: [{ points: this.seriesOf((s) => s.cpu), colorVar: '--c-cpu' }],
        style,
        colorMode,
        maxFixed: 100,
        scaleLabels: pctScale
      }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)
    } else if (this.detail === 'memory') {
      this.paintInteractive('detail', '#cv-detail', '#tip-detail', {
        series: [{ points: this.seriesOf((s) => s.mem), colorVar: '--c-mem' }],
        style,
        colorMode,
        maxFixed: 100,
        scaleLabels: pctScale
      }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)
    } else if (this.detail === 'gpu') {
      this.paintInteractive('detail', '#cv-detail', '#tip-detail', {
        series: [{ points: this.seriesOf((s) => s.gpu), colorVar: '--c-gpu' }],
        style,
        colorMode,
        maxFixed: 100,
        scaleLabels: pctScale
      }, (hit) => `${hit.values[0] != null ? `${Math.round(hit.values[0])}%` : '–'} · ${formatAgo((now - hit.ts) / 1000)}`)
    } else if (this.detail === 'network') {
      this.paintInteractive('detail', '#cv-detail', '#tip-detail', {
        series: [
          { points: this.seriesOf((s) => s.netRx), colorVar: '--c-net-down' },
          { points: this.seriesOf((s) => s.netTx), colorVar: '--c-net-up', secondary: true }
        ],
        style,
        colorMode,
        scaleKey: 'net',
        scaleLabels: rateScale
      }, (hit) => `↓${hit.values[0] != null ? formatRate(hit.values[0]) : '–'} · ↑${hit.values[1] != null ? formatRate(hit.values[1]) : '–'}`)
    } else if (this.detail === 'disk') {
      this.paintInteractive('detail', '#cv-detail', '#tip-detail', {
        series: [
          { points: this.seriesOf((s) => s.diskRead), colorVar: '--c-disk-read' },
          { points: this.seriesOf((s) => s.diskWrite), colorVar: '--c-disk-write', secondary: true }
        ],
        style,
        colorMode,
        scaleKey: 'disk',
        scaleLabels: rateScale
      }, (hit) => `L ${hit.values[0] != null ? formatRate(hit.values[0]) : '–'} · E ${hit.values[1] != null ? formatRate(hit.values[1]) : '–'}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Eventos
  // ---------------------------------------------------------------------------

  private bindEvents(): void {
    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null
      if (!target) return

      if (target.closest('[data-sys-toggle-size]')) {
        this.cb.onToggleExpand()
        return
      }
      if (target.closest('[data-detail-back]')) {
        this.openDetail(null)
        return
      }
      const sortBtn = target.closest<HTMLButtonElement>('[data-proc-sort]')
      if (sortBtn) {
        const next = sortBtn.dataset.procSort === 'mem' ? 'mem' : 'cpu'
        if (next !== this.procSort) {
          this.procSort = next
          this.render()
        }
        return
      }
      const openCard = target.closest<HTMLElement>('[data-open-detail]')
      if (openCard) {
        const id = openCard.dataset.openDetail as MetricDetailId | undefined
        if (id) this.openDetail(id)
      }
    })

    this.root.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      const target = event.target as HTMLElement | null
      if (!target || target.matches('button')) return
      const card = target.closest<HTMLElement>('[data-open-detail]')
      if (card) {
        event.preventDefault()
        const id = card.dataset.openDetail as MetricDetailId | undefined
        if (id) this.openDetail(id)
      }
    })

    // Hover sobre cualquier canvas interactivo
    const interactive: Array<[string, string]> = [
      ['cpu', '#cv-cpu'],
      ['memory', '#cv-mem'],
      ['gpu', '#cv-gpu'],
      ['network', '#cv-net'],
      ['disk', '#cv-disk'],
      ['detail', '#cv-detail']
    ]
    for (const [key, sel] of interactive) {
      const cv = this.q<HTMLCanvasElement>(sel)
      if (!cv) continue
      cv.addEventListener('pointermove', (event) => {
        const rect = cv.getBoundingClientRect()
        this.hoverMap.set(key, { x: event.clientX - rect.left })
        this.redrawCanvases()
      })
      cv.addEventListener('pointerleave', () => {
        if (this.hoverMap.delete(key)) this.redrawCanvases()
      })
    }
  }
}
