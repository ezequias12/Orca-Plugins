// Modelo de métricas de sistema para el Centro de Control. Puro, sin I/O.
import type { SystemIntervalSec } from '../core/prefs.ts'

export type HealthLevel = 'tranquilo' | 'normal' | 'exigido' | 'critico'

export type SystemHealth = {
  level: HealthLevel
  label: string
  cpuAvg10s: number
  memPercent: number
}

export type MetricSupport = 'pending' | 'available' | 'unsupported'

export type SystemSupport = {
  gpu: MetricSupport
  network: MetricSupport
  diskIo: MetricSupport
  processes: MetricSupport
}

export type CpuSnapshot = {
  total: number | null
  cores: Array<number | null>
  count: number
}

export type MemorySnapshot = {
  usedBytes: number
  totalBytes: number
  percent: number
}

export type GpuMemoryKind = 'dedicated' | 'shared'

export type GpuSnapshot = {
  name: string
  util: number
  memUsedBytes: number
  memTotalBytes: number | null
  memKind: GpuMemoryKind
  sharedLimitBytes?: number | null
  tempC: number | null
  source?: string
}

export type NetworkSnapshot = {
  rxBps: number | null
  txBps: number | null
  ifCount: number
}

export type DiskSpaceSnapshot = {
  mount: string
  usedBytes: number
  totalBytes: number
  percent: number
}

export type DiskSnapshot = {
  readBps: number | null
  writeBps: number | null
  drives: number
  space: DiskSpaceSnapshot | null
}

export type ProcessGroup = {
  name: string
  cpu: number | null
  memBytes: number
  count: number
}

export type HistorySample = {
  ts: number
  cpu: number | null
  mem: number | null
  gpu: number | null
  netRx: number | null
  netTx: number | null
  diskRead: number | null
  diskWrite: number | null
}

export type SystemSnapshot = {
  cpu: CpuSnapshot | null
  memory: MemorySnapshot | null
  gpu: GpuSnapshot | null
  network: NetworkSnapshot | null
  disk: DiskSnapshot | null
  processesByCpu: ProcessGroup[]
  processesByMem: ProcessGroup[]
  hasProcesses: boolean
  support: SystemSupport
  fallbackNotice: string | null
  health: SystemHealth
  history: HistorySample[]
  paused: boolean
  intervalSec: SystemIntervalSec
  updatedAt: number
}

export type SystemWatchOutput = {
  rev: string
  snapshot: SystemSnapshot | null
}

export type SystemStatusBarTone = 'neutral' | 'warning' | 'danger'

export type SystemStatusBarUpdate = {
  visible: boolean
  text: string
  icon: 'gauge' | 'activity'
  tone: SystemStatusBarTone
  tooltip: string
}
