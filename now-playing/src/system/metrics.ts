// Cálculos puros de métricas de sistema: deltas de CPU, tasas con reinicio de contador,
// agrupación de procesos con PID reutilizado, estado de salud y formato de barra de estado.
import type { SystemBarMetricsPrefs } from '../core/prefs.ts'
import type { RawHelperProcess } from '../sources/smtc-windows.ts'
import type {
  CpuSnapshot,
  HealthLevel,
  ProcessGroup,
  SystemHealth,
  SystemSnapshot,
  SystemStatusBarTone,
  SystemStatusBarUpdate
} from './model.ts'

export type CpuCoreTimes = {
  user: number
  nice: number
  sys: number
  idle: number
  irq: number
}

export type ProcessPrevEntry = {
  cpuTicks: number
}

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min

/** Calcula uso de CPU total y por núcleo (0..100) a partir de dos lecturas de `os.cpus()`.
 *  Sin lectura previa válida devuelve `null` (nunca 0 inventado). */
export function computeCpuDelta(
  prev: readonly CpuCoreTimes[] | null,
  next: readonly CpuCoreTimes[]
): CpuSnapshot {
  const count = next.length
  if (!count) return { total: null, cores: [], count: 0 }
  if (!prev || prev.length !== count) {
    return { total: null, cores: new Array<number | null>(count).fill(null), count }
  }
  const cores: Array<number | null> = new Array<number | null>(count)
  let totalBusy = 0
  let totalAll = 0
  for (let i = 0; i < count; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    const dUser = Math.max(0, b.user - a.user)
    const dNice = Math.max(0, b.nice - a.nice)
    const dSys = Math.max(0, b.sys - a.sys)
    const dIrq = Math.max(0, b.irq - a.irq)
    const dIdle = Math.max(0, b.idle - a.idle)
    const busy = dUser + dNice + dSys + dIrq
    const all = busy + dIdle
    cores[i] = all > 0 ? clamp((busy / all) * 100, 0, 100) : 0
    totalBusy += busy
    totalAll += all
  }
  const total = totalAll > 0 ? clamp((totalBusy / totalAll) * 100, 0, 100) : 0
  return { total, cores, count }
}

/**
 * Tasa en bytes/seg entre dos contadores acumulativos.
 * Si el contador se reinició (`next < prev`) o `dtSec <= 0`, devuelve null para evitar picos falsos.
 */
export function computeRateDelta(prevBytes: number, nextBytes: number, dtSec: number): number | null {
  if (!Number.isFinite(prevBytes) || !Number.isFinite(nextBytes) || !Number.isFinite(dtSec) || dtSec <= 0) {
    return null
  }
  if (nextBytes < prevBytes) return null
  return (nextBytes - prevBytes) / dtSec
}

/** Normaliza el nombre del ejecutable para mostrar y agrupar (`Chrome.exe` -> `Chrome`). */
export function cleanProcessName(raw: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/\.exe$/i, '')
}

/**
 * Calcula % de CPU normalizado al total de la máquina (0..100) y agrupa por ejecutable.
 * Identifica cada instancia por `pid:createTime` para no confundir PIDs reutilizados.
 * Excluye Idle (PID 0 o System Idle Process).
 */
export function computeProcessGroups(
  prevMap: ReadonlyMap<string, ProcessPrevEntry> | null,
  nextList: readonly RawHelperProcess[],
  deltaSysTotalTicks: number,
  topLimit = 20
): {
  nextMap: Map<string, ProcessPrevEntry>
  byCpu: ProcessGroup[]
  byMem: ProcessGroup[]
} {
  const nextMap = new Map<string, ProcessPrevEntry>()
  const groups = new Map<string, ProcessGroup>()
  const validDelta = Number.isFinite(deltaSysTotalTicks) && deltaSysTotalTicks > 0

  for (let i = 0; i < nextList.length; i += 1) {
    const proc = nextList[i]!
    if (proc.p <= 0) continue
    const clean = cleanProcessName(proc.n)
    if (!clean || clean.toLowerCase() === 'system idle process') continue

    const instanceKey = `${proc.p}:${proc.c}`
    nextMap.set(instanceKey, { cpuTicks: proc.t })

    let cpu: number | null = null
    if (prevMap && validDelta) {
      const prev = prevMap.get(instanceKey)
      if (prev && proc.t >= prev.cpuTicks) {
        cpu = clamp(((proc.t - prev.cpuTicks) / deltaSysTotalTicks) * 100, 0, 100)
      }
    }

    const groupKey = clean.toLowerCase()
    const existing = groups.get(groupKey)
    if (existing) {
      if (cpu !== null) {
        existing.cpu = existing.cpu === null ? cpu : clamp(existing.cpu + cpu, 0, 100)
      }
      existing.memBytes += Math.max(0, proc.m)
      existing.count += 1
    } else {
      groups.set(groupKey, {
        name: clean,
        cpu,
        memBytes: Math.max(0, proc.m),
        count: 1
      })
    }
  }

  const all = [...groups.values()]
  const byCpu = all
    .slice()
    .sort((a, b) => {
      if (a.cpu === null && b.cpu !== null) return 1
      if (a.cpu !== null && b.cpu === null) return -1
      const dCpu = (b.cpu ?? 0) - (a.cpu ?? 0)
      return dCpu || b.memBytes - a.memBytes || a.name.localeCompare(b.name)
    })
    .slice(0, topLimit)
  const byMem = all
    .slice()
    .sort((a, b) => b.memBytes - a.memBytes || (b.cpu ?? -1) - (a.cpu ?? -1) || a.name.localeCompare(b.name))
    .slice(0, topLimit)

  return { nextMap, byCpu, byMem }
}

const HEALTH_LABEL: Record<HealthLevel, string> = {
  tranquilo: 'Tranquilo',
  normal: 'Normal',
  exigido: 'Exigido',
  critico: 'Crítico'
}

/** Estado de salud en una palabra según CPU promedio de 10 s y uso de memoria actual. */
export function computeHealth(cpuAvg10s: number, memPercent: number): SystemHealth {
  const cpu = clamp(cpuAvg10s, 0, 100)
  const mem = clamp(memPercent, 0, 100)
  let level: HealthLevel = 'tranquilo'
  if (cpu >= 90 || mem >= 92) level = 'critico'
  else if (cpu >= 70 || mem >= 82) level = 'exigido'
  else if (cpu >= 25 || mem >= 55) level = 'normal'
  return { level, label: HEALTH_LABEL[level], cpuAvg10s: cpu, memPercent: mem }
}

/** Tono para la barra de estado: warning/danger solo con uso alto sostenido (>= 3 muestras). */
export function computeSustainedTone(
  warnStreak: number,
  dangerStreak: number,
  requiredSamples = 3
): SystemStatusBarTone {
  if (dangerStreak >= requiredSamples) return 'danger'
  if (warnStreak >= requiredSamples) return 'warning'
  return 'neutral'
}

/** Número con coma decimal rioplatense (`11,2`). */
export function formatDecimal(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return '0'
  return value.toFixed(decimals).replace('.', ',')
}

/** Bytes a unidad legible (`512 B`, `14 KB`, `1,8 MB`, `11,2 GB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  if (idx === 0) return `${Math.round(value)} B`
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 1
  return `${formatDecimal(value, decimals)} ${units[idx]}`
}

/** Gigabytes compactos para pares `11,2 / 16 GB`. */
export function formatGbPair(usedBytes: number, totalBytes: number): string {
  const gb = 1024 ** 3
  const used = Math.max(0, usedBytes) / gb
  const total = Math.max(0, totalBytes) / gb
  const usedStr = used >= 100 ? String(Math.round(used)) : formatDecimal(used, 1)
  const totalStr = total >= 100 ? String(Math.round(total)) : total % 1 < 0.05 ? String(Math.round(total)) : formatDecimal(total, 1)
  return `${usedStr} / ${totalStr} GB`
}

/** Velocidad legible (`0 B/s`, `240 KB/s`, `12,4 MB/s`). */
export function formatRate(bps: number): string {
  if (!Number.isFinite(bps) || bps < 1) return '0 B/s'
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let value = bps
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  if (idx === 0) return `${Math.round(value)} B/s`
  const decimals = value >= 100 ? 0 : 1
  return `${formatDecimal(value, decimals)} ${units[idx]}`
}

/** Velocidad ultra compacta para la barra de estado (`0K`, `240K`, `1,2M`). */
export function formatRateShort(bps: number): string {
  if (!Number.isFinite(bps) || bps < 1024) return `${Math.max(0, Math.round(bps || 0))}B`
  const kb = bps / 1024
  if (kb < 1024) return `${Math.round(kb)}K`
  const mb = kb / 1024
  if (mb < 1024) return `${mb >= 10 ? Math.round(mb) : formatDecimal(mb, 1)}M`
  const gb = mb / 1024
  return `${formatDecimal(gb, 1)}G`
}

/** Arma el ítem de barra de estado de sistema respetando el límite de 64 caracteres de Orca. */
export function formatSystemStatusBar(
  snapshot: Pick<SystemSnapshot, 'cpu' | 'memory' | 'gpu' | 'network' | 'health'>,
  metrics: SystemBarMetricsPrefs,
  tone: SystemStatusBarTone,
  enabled: boolean
): SystemStatusBarUpdate {
  if (!enabled) {
    return { visible: false, text: '', icon: 'gauge', tone: 'neutral', tooltip: 'Centro de Control' }
  }
  const parts: string[] = []
  if (metrics.cpu && snapshot.cpu && snapshot.cpu.total !== null) {
    parts.push(`CPU ${Math.round(snapshot.cpu.total)}%`)
  }
  if (metrics.ram && snapshot.memory) {
    parts.push(`RAM ${Math.round(snapshot.memory.percent)}%`)
  }
  if (metrics.gpu && snapshot.gpu) {
    parts.push(`GPU ${Math.round(snapshot.gpu.util)}%`)
  }
  if (metrics.net && snapshot.network && snapshot.network.rxBps !== null && snapshot.network.txBps !== null) {
    parts.push(`↓${formatRateShort(snapshot.network.rxBps)} ↑${formatRateShort(snapshot.network.txBps)}`)
  }
  if (parts.length === 0) {
    return { visible: false, text: '', icon: 'gauge', tone: 'neutral', tooltip: 'Centro de Control' }
  }

  let text = parts.join(' · ')
  if (text.length > 64) {
    // Recorte seguro si se combinan métricas con valores muy largos.
    text = `${text.slice(0, 63).trimEnd()}…`
  }

  const tipParts: string[] = [`Sistema: ${snapshot.health.label}`]
  if (snapshot.cpu && snapshot.cpu.total !== null) tipParts.push(`CPU ${Math.round(snapshot.cpu.total)}%`)
  if (snapshot.memory) tipParts.push(`RAM ${formatGbPair(snapshot.memory.usedBytes, snapshot.memory.totalBytes)}`)
  if (snapshot.gpu) {
    const temp = snapshot.gpu.tempC != null ? ` ${snapshot.gpu.tempC}°C` : ''
    tipParts.push(`GPU ${Math.round(snapshot.gpu.util)}%${temp}`)
  }
  if (snapshot.network && snapshot.network.rxBps !== null && snapshot.network.txBps !== null) {
    tipParts.push(`Red ↓${formatRate(snapshot.network.rxBps)} ↑${formatRate(snapshot.network.txBps)}`)
  }

  return {
    visible: true,
    text,
    icon: 'gauge',
    tone,
    tooltip: tipParts.join(' · ').slice(0, 250)
  }
}
