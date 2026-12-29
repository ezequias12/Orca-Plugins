// Anillo de capacidad fija para el historial de métricas de sistema (60 muestras en memoria).
import type { HistorySample } from './model.ts'

export const HISTORY_CAPACITY = 60

export class HistoryRing {
  private readonly capacity: number
  private readonly items: HistorySample[] = []

  constructor(capacity = HISTORY_CAPACITY) {
    this.capacity = Math.max(1, capacity)
  }

  push(sample: HistorySample): void {
    if (this.items.length >= this.capacity) {
      this.items.shift()
    }
    this.items.push(sample)
  }

  get length(): number {
    return this.items.length
  }

  clear(): void {
    this.items.length = 0
  }

  snapshot(): HistorySample[] {
    return this.items.slice()
  }

  /** Promedio de los valores no nulos dentro de los últimos `windowMs` ms. */
  averageRecent(
    windowMs: number,
    nowMs: number,
    pick: (sample: HistorySample) => number | null
  ): number | null {
    const cutoff = nowMs - windowMs
    let sum = 0
    let count = 0
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const item = this.items[i]!
      if (item.ts < cutoff) break
      const value = pick(item)
      if (value !== null && Number.isFinite(value)) {
        sum += value
        count += 1
      }
    }
    return count > 0 ? sum / count : null
  }
}

/**
 * Convierte el historial en una serie con `null` intercalados cuando hay un hueco largo
 * entre dos muestras consecutivas (por ejemplo, monitor pausado o panel cerrado).
 */
export function seriesWithGaps(
  history: readonly HistorySample[],
  pick: (sample: HistorySample) => number | null,
  gapThresholdMs: number
): Array<{ ts: number; value: number | null } | null> {
  const out: Array<{ ts: number; value: number | null } | null> = []
  for (let i = 0; i < history.length; i += 1) {
    const cur = history[i]!
    if (i > 0) {
      const prev = history[i - 1]!
      if (cur.ts - prev.ts > gapThresholdMs) {
        out.push(null)
      }
    }
    const v = pick(cur)
    out.push(v === null ? null : { ts: cur.ts, value: v })
  }
  return out
}
