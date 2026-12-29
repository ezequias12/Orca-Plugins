// Módulo de vista y controles de Música (modo compacto y modo detallado, sin librerías externas).
// Todo texto proveniente de apps de Windows se escribe siempre con textContent.
import type { ControlAction, MediaSession, NowPlayingSnapshot, RecentTrack, RepeatMode } from '../src/core/model.ts'
import { interpolatePosition, nextRepeatMode } from '../src/core/state.ts'
import { activeOf, formatClock, formatRecentAgo, progressRatio, secondaryLine, STATUS_LABEL } from './view.ts'

const THUMBNAIL_RE = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i
const UNSUPPORTED_RE = /Windows \(SMTC\)/
const SEEK_KEY_THROTTLE_MS = 200
const VOLUME_SEND_THROTTLE_MS = 80
const VOLUME_PENDING_MS = 1500
const VOLUME_MATCH_EPSILON = 0.010001
const VOLUME_SILENT_MAX = 0.005
const VOLUME_STEP_SMALL = 0.05
const VOLUME_STEP_LARGE = 0.1
const VOLUME_DEFAULT_RESTORE = 0.5

type VolumePending = { volume: number; muted: boolean; expiresAt: number }
type VolumeQueuedSend = { sessionId: string; volume: number }

function quantizeVolume(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, Math.round(value * 100) / 100))
}

export type MusicCallbacks = {
  onControl: (
    action: ControlAction,
    extra?: { positionSec?: number; shuffle?: boolean; repeatMode?: RepeatMode; volume?: number; muted?: boolean }
  ) => void
  onSelectSession: (sessionId: string) => void
  onToggleExpand: () => void
}

export class MusicView {
  private readonly root: HTMLElement
  private readonly cb: MusicCallbacks
  private snapshot: NowPlayingSnapshot | null = null
  private current: MediaSession | null = null
  private mode: 'hidden' | 'compact' | 'detailed' = 'compact'
  private canToggleSize = true
  private coverBackdrop = true
  private dragging = false
  private dragRatio = 0
  private activeBar: HTMLElement | null = null
  private progressTimer: ReturnType<typeof setInterval> | undefined
  private seekThrottleTimer: ReturnType<typeof setTimeout> | undefined
  private lastKeySeekAt = 0
  private queuedKeySeekPos: number | null = null
  private trackKey = ''
  private backdropSrc = ''
  private volumeDragging = false
  private volActiveSlider: HTMLElement | null = null
  private volPending: VolumePending | null = null
  private volPendingId: string | null = null
  private volPendingTimer: ReturnType<typeof setTimeout> | undefined
  private volSendTimer: ReturnType<typeof setTimeout> | undefined
  private volLastSendAt = 0
  private volQueued: VolumeQueuedSend | null = null
  private readonly lastNonZero = new Map<string, number>()

  constructor(root: HTMLElement, cb: MusicCallbacks) {
    this.root = root
    this.cb = cb
    this.bindEvents()
  }

  get activeSession(): MediaSession | null {
    return this.current
  }

  setState(params: {
    snapshot: NowPlayingSnapshot | null
    mode: 'hidden' | 'compact' | 'detailed'
    canToggleSize: boolean
    coverBackdrop: boolean
  }): void {
    this.snapshot = params.snapshot
    this.mode = params.mode
    this.canToggleSize = params.canToggleSize
    this.coverBackdrop = params.coverBackdrop
    this.render()
  }

  syncVisibility(): void {
    this.syncProgressTimer()
    if (!document.hidden) this.tickProgress()
  }

  dispose(): void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer)
      this.progressTimer = undefined
    }
    if (this.seekThrottleTimer) {
      clearTimeout(this.seekThrottleTimer)
      this.seekThrottleTimer = undefined
    }
    if (this.volPendingTimer) {
      clearTimeout(this.volPendingTimer)
      this.volPendingTimer = undefined
    }
    if (this.volSendTimer) {
      clearTimeout(this.volSendTimer)
      this.volSendTimer = undefined
    }
  }

  private q<T extends HTMLElement = HTMLElement>(selector: string): T | null {
    return this.root.querySelector<T>(selector)
  }

  private setText(selector: string, text: string): void {
    const node = this.q(selector)
    if (node && node.textContent !== text) node.textContent = text
  }

  private validThumb(url: string | null): string | null {
    if (!url) return null
    const trimmed = url.trim()
    return trimmed.length < 3_000_000 && THUMBNAIL_RE.test(trimmed) ? trimmed : null
  }

  private applyBackdrop(thumbnail: string | null): void {
    const bd = this.q<HTMLElement>('.music-backdrop')
    if (!bd) return
    const valid = this.coverBackdrop ? this.validThumb(thumbnail) : null
    if (valid) {
      if (this.backdropSrc !== valid) {
        this.backdropSrc = valid
        bd.style.backgroundImage = `url("${valid}")`
      }
      bd.classList.add('on')
    } else {
      if (this.backdropSrc !== '') {
        this.backdropSrc = ''
        bd.style.backgroundImage = ''
      }
      bd.classList.remove('on')
    }
  }

  private setCover(imgSel: string, phSel: string, thumbnail: string | null): void {
    const img = this.q<HTMLImageElement>(imgSel)
    const ph = this.q<HTMLElement>(phSel)
    if (!img || !ph) return
    const valid = this.validThumb(thumbnail)
    if (valid && img.dataset.failedFor !== valid) {
      if (img.getAttribute('src') !== valid) {
        img.dataset.failedFor = ''
        img.setAttribute('src', valid)
      }
      img.hidden = false
      ph.hidden = true
      img.onerror = () => {
        img.dataset.failedFor = valid
        img.hidden = true
        ph.hidden = false
      }
    } else {
      img.hidden = true
      img.removeAttribute('src')
      ph.hidden = false
    }
  }

  private render(): void {
    this.root.hidden = this.mode === 'hidden'
    this.root.dataset.mode = this.mode
    this.root.dataset.solo = String(this.mode === 'detailed' && !this.canToggleSize)
    if (this.mode === 'hidden') {
      this.current = null
      this.resetVolumeState(null)
      this.applyBackdrop(null)
      this.syncProgressTimer()
      return
    }

    const compactEl = this.q('#music-compact')!
    const detailEl = this.q('#music-detail')!
    const emptyCompactEl = this.q('#music-empty-compact')!
    const emptyDetailEl = this.q('#music-empty-detail')!
    const loadingEl = this.q('#music-loading')!

    compactEl.hidden = true
    detailEl.hidden = true
    emptyCompactEl.hidden = true
    emptyDetailEl.hidden = true
    loadingEl.hidden = true

    if (!this.snapshot) {
      this.current = null
      this.resetVolumeState(null)
      this.applyBackdrop(null)
      loadingEl.hidden = false
      this.syncProgressTimer()
      return
    }

    this.current = activeOf(this.snapshot)
    this.resetVolumeState(this.current?.id ?? null)

    // Botones de expandir/achicar (visibles solo cuando el sistema también está en el panel)
    const expandBtns = this.root.querySelectorAll<HTMLButtonElement>('[data-music-toggle-size]')
    for (let i = 0; i < expandBtns.length; i += 1) {
      expandBtns[i]!.hidden = !this.canToggleSize
    }

    if (!this.current) {
      this.applyBackdrop(null)
      if (UNSUPPORTED_RE.test(this.snapshot.problem ?? '')) {
        this.syncProgressTimer()
        return
      }
      if (this.mode === 'compact') {
        emptyCompactEl.hidden = false
      } else {
        emptyDetailEl.hidden = false
        this.renderRecent('#music-recent-empty-list', '#music-recent-empty-wrap', this.snapshot.recent)
      }
      this.syncProgressTimer()
      return
    }

    this.applyBackdrop(this.current.thumbnail)

    // Salto limpio sin transición cuando cambia la pista
    const key = `${this.current.id}|${this.current.title}`
    if (key !== this.trackKey) {
      this.trackKey = key
      const bars = this.root.querySelectorAll<HTMLElement>('.m-progress')
      for (let i = 0; i < bars.length; i += 1) {
        const bar = bars[i]!
        bar.classList.add('no-transition')
        setTimeout(() => bar.classList.remove('no-transition'), 60)
      }
    }

    if (this.mode === 'compact') {
      compactEl.hidden = false
      compactEl.dataset.status = this.current.status
      compactEl.classList.toggle('no-seek', !this.current.capabilities.canSeek)
      this.setCover('#mc-cover', '#mc-ph', this.current.thumbnail)
      const titleNode = this.q('#mc-title')
      const titleText = this.current.title || this.current.app.label
      if (titleNode) {
        if (titleNode.textContent !== titleText) titleNode.textContent = titleText
        titleNode.title = titleText
      }
      const artist = this.current.artist.trim()
      const appLabel = this.current.app.label
      const showArtist = Boolean(artist && artist.toLowerCase() !== appLabel.toLowerCase())
      const artistNode = this.q('#mc-artist')
      const sepNode = this.q('#mc-sep')
      const dotNode = this.q<HTMLElement>('#mc-app-dot')
      const appNode = this.q('#mc-app')
      if (artistNode) {
        artistNode.hidden = !showArtist
        if (showArtist && artistNode.textContent !== artist) artistNode.textContent = artist
        artistNode.title = artist
      }
      if (sepNode) sepNode.hidden = !showArtist
      if (dotNode) dotNode.style.background = this.current.app.accent
      if (appNode) {
        if (appNode.textContent !== appLabel) appNode.textContent = appLabel
        appNode.title = appLabel
      }
    } else {
      detailEl.hidden = false
      detailEl.dataset.status = this.current.status
      detailEl.classList.toggle('no-seek', !this.current.capabilities.canSeek)
      this.setCover('#md-cover', '#md-ph', this.current.thumbnail)
      const dot = this.q<HTMLElement>('#md-app-dot')
      if (dot) dot.style.background = this.current.app.accent
      this.setText('#md-app', this.current.app.label)
      this.setText('#md-status', STATUS_LABEL[this.current.status])
      const titleNode = this.q('#md-title')
      const titleText = this.current.title || this.current.app.label
      if (titleNode) {
        if (titleNode.textContent !== titleText) titleNode.textContent = titleText
        titleNode.title = titleText
      }
      const subText = secondaryLine(this.current)
      const subNode = this.q('#md-sub')
      if (subNode) {
        if (subNode.textContent !== subText) subNode.textContent = subText
        subNode.title = subText
      }
      this.setText(
        '#md-total',
        this.current.timeline.durationSec > 0 ? formatClock(this.current.timeline.durationSec) : ''
      )
      this.renderSessions(this.snapshot)
      this.renderRecent('#md-recent-list', '#md-recent-wrap', this.snapshot.recent)
    }

    this.syncTransport(this.current)
    this.syncVolume(this.current)
    this.tickProgress()
    this.syncProgressTimer()
  }

  private syncTransport(session: MediaSession): void {
    const playing = session.status === 'playing'
    const buttons = this.root.querySelectorAll<HTMLButtonElement>('[data-action]')
    for (let i = 0; i < buttons.length; i += 1) {
      const btn = buttons[i]!
      const action = btn.dataset.action
      if (action === 'toggle') {
        btn.disabled = playing ? !session.capabilities.canPause : !session.capabilities.canPlay
        btn.setAttribute('aria-label', playing ? 'Pausar' : 'Reproducir')
      } else if (action === 'next') {
        btn.disabled = !session.capabilities.canNext
      } else if (action === 'previous') {
        btn.disabled = !session.capabilities.canPrevious
      } else if (action === 'shuffle') {
        const supported = session.capabilities.canShuffle === true
        btn.hidden = !supported
        const on = session.shuffleActive === true
        btn.classList.toggle('active', on)
        btn.setAttribute('aria-pressed', String(on))
        btn.setAttribute('aria-label', on ? 'Desactivar aleatorio' : 'Activar aleatorio')
      } else if (action === 'repeat') {
        const supported = session.capabilities.canRepeat === true
        btn.hidden = !supported
        const mode = session.repeatMode ?? 'none'
        const on = mode === 'list' || mode === 'track'
        btn.classList.toggle('active', on)
        btn.dataset.repeat = mode
        btn.setAttribute('aria-pressed', String(on))
        btn.setAttribute(
          'aria-label',
          mode === 'track' ? 'Repetir canción activado' : mode === 'list' ? 'Repetir lista activado' : 'Activar repetición'
        )
      }
    }

    const bars = this.root.querySelectorAll<HTMLElement>('.m-progress')
    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!
      bar.setAttribute('aria-disabled', String(!session.capabilities.canSeek))
      bar.tabIndex = session.capabilities.canSeek ? 0 : -1
    }
  }

  private volumeSupported(session: MediaSession): boolean {
    return (
      session.capabilities.canVolume === true &&
      typeof session.volume === 'number' &&
      Number.isFinite(session.volume)
    )
  }

  private getVolumeDisplay(session: MediaSession): { volume: number; muted: boolean } {
    if (this.volPending && this.volPendingId === session.id) {
      if (Date.now() <= this.volPending.expiresAt) {
        return { volume: this.volPending.volume, muted: this.volPending.muted }
      }
      this.clearVolumePending()
    }
    const raw = typeof session.volume === 'number' && Number.isFinite(session.volume) ? session.volume : 0
    return { volume: quantizeVolume(raw), muted: session.muted === true }
  }

  private clearVolumePending(): void {
    this.volPending = null
    this.volPendingId = null
    if (this.volPendingTimer) {
      clearTimeout(this.volPendingTimer)
      this.volPendingTimer = undefined
    }
  }

  private armVolumePendingTimer(): void {
    if (this.volPendingTimer) {
      clearTimeout(this.volPendingTimer)
      this.volPendingTimer = undefined
    }
    if (!this.volPending) return
    const wait = Math.max(20, this.volPending.expiresAt - Date.now())
    this.volPendingTimer = setTimeout(() => {
      this.volPendingTimer = undefined
      if (!this.volPending) return
      if (Date.now() < this.volPending.expiresAt) {
        this.armVolumePendingTimer()
        return
      }
      this.clearVolumePending()
      if (this.current) this.paintVolume(this.current)
    }, wait)
  }

  private reconcileVolume(session: MediaSession): void {
    if (!this.volPending || this.volPendingId !== session.id) return
    if (this.volumeDragging) return
    const remoteVolume = quantizeVolume(session.volume ?? 0)
    const remoteMuted = session.muted === true
    if (
      Math.abs(remoteVolume - this.volPending.volume) <= VOLUME_MATCH_EPSILON &&
      remoteMuted === this.volPending.muted
    ) {
      this.clearVolumePending()
    }
  }

  private paintVolume(session: MediaSession): void {
    const supported = this.volumeSupported(session)
    const compact = this.q('#music-compact')
    if (compact) compact.classList.toggle('has-volume', supported)
    const rows = this.root.querySelectorAll<HTMLElement>('[data-vol-row]')
    for (let i = 0; i < rows.length; i += 1) rows[i]!.hidden = !supported
    if (!supported) return

    const { volume, muted } = this.getVolumeDisplay(session)
    if (volume > VOLUME_SILENT_MAX) this.lastNonZero.set(session.id, volume)
    const silent = muted || volume <= VOLUME_SILENT_MAX
    const level = silent ? 'off' : volume < 0.5 ? 'low' : 'high'
    const pct = Math.min(100, Math.max(0, volume * 100))
    const pctText = `${Math.round(pct)}%`
    const muteLabel = silent ? 'Activar sonido' : 'Silenciar'
    const sliderLabel = `Volumen de ${session.app.label}`

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!
      row.classList.toggle('muted', silent)
      const btn = row.querySelector<HTMLButtonElement>('[data-vol-mute]')
      if (btn) {
        btn.dataset.level = level
        btn.setAttribute('aria-label', muteLabel)
        btn.title = muteLabel
      }
      const slider = row.querySelector<HTMLElement>('.vol-slider')
      if (slider) {
        slider.setAttribute('aria-label', sliderLabel)
        slider.title = sliderLabel
        slider.setAttribute('aria-valuenow', String(Math.round(pct)))
        slider.setAttribute('aria-valuetext', pctText)
        const fill = slider.querySelector<HTMLElement>('.vol-fill')
        if (fill) fill.style.width = `${pct.toFixed(2)}%`
        const thumb = slider.querySelector<HTMLElement>('.vol-thumb')
        if (thumb) thumb.style.left = `${pct.toFixed(2)}%`
      }
      const pctNode = row.querySelector<HTMLElement>('.vol-pct')
      if (pctNode && pctNode.textContent !== pctText) pctNode.textContent = pctText
    }
  }

  private syncVolume(session: MediaSession): void {
    if (!this.volumeSupported(session)) {
      if (this.volPendingId === session.id) this.clearVolumePending()
      this.clearQueuedVolumeSend()
      if (this.volumeDragging) this.endVolumeDrag(false)
    } else {
      this.reconcileVolume(session)
    }
    this.paintVolume(session)
  }

  private resetVolumeState(sessionId: string | null): void {
    if (this.volPending && this.volPendingId !== sessionId) this.clearVolumePending()
    if (this.volQueued && this.volQueued.sessionId !== sessionId) this.clearQueuedVolumeSend()
    if (sessionId !== null) return
    if (this.volumeDragging) this.endVolumeDrag(false)
    this.q('#music-compact')?.classList.remove('has-volume')
    const rows = this.root.querySelectorAll<HTMLElement>('[data-vol-row]')
    for (let i = 0; i < rows.length; i += 1) rows[i]!.hidden = true
  }

  private clearQueuedVolumeSend(): void {
    if (this.volSendTimer) {
      clearTimeout(this.volSendTimer)
      this.volSendTimer = undefined
    }
    this.volQueued = null
  }

  private flushQueuedVolume(): void {
    const queued = this.volQueued
    this.volQueued = null
    if (!queued || this.current?.id !== queued.sessionId) return
    this.volLastSendAt = Date.now()
    this.cb.onControl('volume', { volume: queued.volume })
  }

  private queueVolumeSend(sessionId: string, volume: number, immediate: boolean): void {
    const value = quantizeVolume(volume)
    if (immediate) {
      this.clearQueuedVolumeSend()
      this.volLastSendAt = Date.now()
      this.cb.onControl('volume', { volume: value })
      return
    }
    this.volQueued = { sessionId, volume: value }
    if (this.volSendTimer) return
    const wait = VOLUME_SEND_THROTTLE_MS - (Date.now() - this.volLastSendAt)
    if (wait <= 0) {
      this.flushQueuedVolume()
      return
    }
    this.volSendTimer = setTimeout(() => {
      this.volSendTimer = undefined
      this.flushQueuedVolume()
    }, wait)
  }

  private applyLocalVolume(session: MediaSession, volume: number, immediate: boolean): void {
    const nextVolume = quantizeVolume(volume)
    const prev = this.getVolumeDisplay(session)
    const nextMuted = nextVolume > 0 ? false : prev.muted
    this.volPending = { volume: nextVolume, muted: nextMuted, expiresAt: Date.now() + VOLUME_PENDING_MS }
    this.volPendingId = session.id
    this.armVolumePendingTimer()
    this.paintVolume(session)
    this.queueVolumeSend(session.id, nextVolume, immediate)
  }

  private previewVolume(slider: HTMLElement, clientX: number): void {
    const session = this.current
    if (!session || !this.volumeSupported(session)) return
    const rect = slider.getBoundingClientRect()
    const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0
    const volume = quantizeVolume(ratio)
    const display = this.getVolumeDisplay(session)
    if (Math.abs(volume - display.volume) < 0.0001 && (volume <= 0 || !display.muted)) return
    this.applyLocalVolume(session, volume, false)
  }

  private endVolumeDrag(commit: boolean): void {
    if (!this.volumeDragging) return
    this.volumeDragging = false
    const slider = this.volActiveSlider
    this.volActiveSlider = null
    if (slider) slider.classList.remove('dragging')
    const session = this.current
    if (!commit || !session || !this.volumeSupported(session)) return
    const display = this.getVolumeDisplay(session)
    const volume = quantizeVolume(display.volume)
    this.volPending = { volume, muted: display.muted, expiresAt: Date.now() + VOLUME_PENDING_MS }
    this.volPendingId = session.id
    this.armVolumePendingTimer()
    this.paintVolume(session)
    this.queueVolumeSend(session.id, volume, true)
  }

  private stepVolume(delta: number): void {
    const session = this.current
    if (!session || !this.volumeSupported(session)) return
    const display = this.getVolumeDisplay(session)
    this.applyLocalVolume(session, display.volume + delta, false)
  }

  private toggleMute(): void {
    const session = this.current
    if (!session || !this.volumeSupported(session)) return
    const display = this.getVolumeDisplay(session)
    if (display.volume <= VOLUME_SILENT_MAX) {
      const stored = this.lastNonZero.get(session.id)
      const restore =
        typeof stored === 'number' && stored > VOLUME_SILENT_MAX ? stored : VOLUME_DEFAULT_RESTORE
      this.applyLocalVolume(session, restore, true)
      return
    }
    const nextMuted = !display.muted
    this.clearQueuedVolumeSend()
    this.volPending = {
      volume: display.volume,
      muted: nextMuted,
      expiresAt: Date.now() + VOLUME_PENDING_MS
    }
    this.volPendingId = session.id
    this.armVolumePendingTimer()
    this.paintVolume(session)
    this.volLastSendAt = Date.now()
    this.cb.onControl('mute', { muted: nextMuted })
  }

  private renderSessions(data: NowPlayingSnapshot): void {
    const wrap = this.q('#md-sessions')
    if (!wrap) return
    wrap.hidden = data.sessions.length < 2
    if (wrap.hidden) {
      wrap.replaceChildren()
      return
    }
    const existing = new Map<string, HTMLButtonElement>()
    for (let i = 0; i < wrap.children.length; i += 1) {
      const node = wrap.children[i] as HTMLButtonElement
      if (node.dataset.key) existing.set(node.dataset.key, node)
    }
    data.sessions.forEach((session, idx) => {
      let btn = existing.get(session.id)
      if (!btn) {
        btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'seg-btn session-chip'
        btn.dataset.key = session.id
        const dot = document.createElement('span')
        dot.className = 'chip-dot'
        dot.setAttribute('aria-hidden', 'true')
        const lbl = document.createElement('span')
        lbl.className = 'chip-label'
        btn.append(dot, lbl)
        btn.addEventListener('click', () => this.cb.onSelectSession(session.id))
      }
      existing.delete(session.id)
      const active = session.id === data.activeSessionId
      btn.classList.toggle('on', active)
      btn.setAttribute('aria-pressed', String(active))
      btn.title = [session.app.label, session.title].filter(Boolean).join(' · ')
      const dot = btn.querySelector<HTMLElement>('.chip-dot')
      if (dot) dot.style.background = session.app.accent
      const lbl = btn.querySelector<HTMLElement>('.chip-label')
      if (lbl && lbl.textContent !== session.app.label) lbl.textContent = session.app.label
      if (wrap.children[idx] !== btn) wrap.insertBefore(btn, wrap.children[idx] ?? null)
    })
    for (const stale of existing.values()) stale.remove()
  }

  private renderRecent(listSel: string, wrapSel: string, recent: readonly RecentTrack[]): void {
    const wrap = this.q(wrapSel)
    const list = this.q(listSel)
    if (!wrap || !list) return
    // Solo informativa: no es clickeable ni simula biblioteca.
    wrap.hidden = recent.length === 0
    this.root.dataset.hasRecent = String(recent.length > 0)
    if (wrap.hidden) {
      list.replaceChildren()
      return
    }
    const items = recent.slice(0, 10)
    const countNode = this.q('#md-recent-count')
    if (countNode) countNode.textContent = `${items.length}`
    const nowMs = Date.now()
    const frag = document.createDocumentFragment()
    for (const item of items) {
      const li = document.createElement('li')
      li.className = 'recent-item'
      const dot = document.createElement('span')
      dot.className = 'recent-dot'
      dot.style.background = item.appAccent
      dot.setAttribute('aria-hidden', 'true')
      const txt = document.createElement('div')
      txt.className = 'recent-text'
      const title = document.createElement('span')
      title.className = 'recent-title'
      title.textContent = item.title
      title.title = item.title
      const sub = document.createElement('span')
      sub.className = 'recent-artist'
      const subText = item.artist && item.artist.toLowerCase() !== item.appLabel.toLowerCase()
        ? `${item.artist} · ${item.appLabel}`
        : item.appLabel
      sub.textContent = subText
      sub.title = subText
      txt.append(title, sub)
      const ago = document.createElement('span')
      ago.className = 'recent-ago num'
      ago.textContent = formatRecentAgo(item.seenAt, nowMs)
      li.append(dot, txt, ago)
      frag.append(li)
    }
    list.replaceChildren(frag)
  }

  private tickProgress(): void {
    if (!this.current || this.dragging) return
    const pos = interpolatePosition(this.current, Date.now())
    const dur = this.current.timeline.durationSec
    const pct = `${(progressRatio(pos, dur) * 100).toFixed(2)}%`
    this.updateBarsVisual(pct, pos, dur)
  }

  private updateBarsVisual(pct: string, pos: number, dur: number): void {
    const fills = this.root.querySelectorAll<HTMLElement>('.m-progress-fill')
    for (let i = 0; i < fills.length; i += 1) fills[i]!.style.width = pct
    const thumbs = this.root.querySelectorAll<HTMLElement>('.m-progress-thumb')
    for (let i = 0; i < thumbs.length; i += 1) thumbs[i]!.style.left = pct
    this.setText('#md-elapsed', formatClock(pos))
    const bars = this.root.querySelectorAll<HTMLElement>('.m-progress')
    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!
      bar.setAttribute('aria-valuemax', String(Math.round(Math.max(0, dur))))
      bar.setAttribute('aria-valuenow', String(Math.round(pos)))
      bar.setAttribute('aria-valuetext', dur > 0 ? `${formatClock(pos)} de ${formatClock(dur)}` : formatClock(pos))
    }
  }

  private syncProgressTimer(): void {
    const wanted = Boolean(this.mode !== 'hidden' && this.current && this.current.status === 'playing' && !document.hidden)
    if (wanted && !this.progressTimer) {
      this.progressTimer = setInterval(() => this.tickProgress(), 250)
    } else if (!wanted && this.progressTimer) {
      clearInterval(this.progressTimer)
      this.progressTimer = undefined
    }
  }

  private previewDrag(bar: HTMLElement, clientX: number): void {
    const rect = bar.getBoundingClientRect()
    this.dragRatio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0
    const pct = `${(this.dragRatio * 100).toFixed(2)}%`
    const dur = Math.max(0, this.current?.timeline.durationSec ?? 0)
    this.updateBarsVisual(pct, this.dragRatio * dur, dur)
  }

  private endDrag(commit: boolean): void {
    if (!this.dragging) return
    this.dragging = false
    this.activeBar?.classList.remove('dragging')
    this.activeBar = null
    if (commit && this.current && this.current.capabilities.canSeek && this.current.timeline.durationSec > 0) {
      this.cb.onControl('seek', { positionSec: this.dragRatio * this.current.timeline.durationSec })
    }
    this.tickProgress()
  }

  private scheduleKeySeek(targetPos: number, dur: number): void {
    const clamped = dur > 0 ? Math.min(dur, Math.max(0, targetPos)) : Math.max(0, targetPos)
    const pct = `${(progressRatio(clamped, dur) * 100).toFixed(2)}%`
    this.updateBarsVisual(pct, clamped, dur)
    const now = Date.now()
    const elapsed = now - this.lastKeySeekAt
    if (elapsed >= SEEK_KEY_THROTTLE_MS && !this.seekThrottleTimer) {
      this.lastKeySeekAt = now
      this.queuedKeySeekPos = null
      this.cb.onControl('seek', { positionSec: clamped })
      return
    }
    this.queuedKeySeekPos = clamped
    if (!this.seekThrottleTimer) {
      const waitMs = Math.max(20, SEEK_KEY_THROTTLE_MS - elapsed)
      this.seekThrottleTimer = setTimeout(() => {
        this.seekThrottleTimer = undefined
        if (this.queuedKeySeekPos !== null && this.current?.capabilities.canSeek) {
          const pos = this.queuedKeySeekPos
          this.queuedKeySeekPos = null
          this.lastKeySeekAt = Date.now()
          this.cb.onControl('seek', { positionSec: pos })
        }
      }, waitMs)
    }
  }

  private bindEvents(): void {
    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null
      const toggleSize = target?.closest<HTMLElement>('[data-music-toggle-size]')
      if (toggleSize) {
        this.cb.onToggleExpand()
        return
      }
      const volBtn = target?.closest<HTMLButtonElement>('[data-vol-mute]')
      if (volBtn) {
        this.toggleMute()
        return
      }
      const btn = target?.closest<HTMLButtonElement>('[data-action]')
      if (!btn || btn.disabled) return
      const action = btn.dataset.action as ControlAction | undefined
      if (!action) return
      if (action === 'shuffle') {
        this.cb.onControl('shuffle', { shuffle: !(this.current?.shuffleActive === true) })
      } else if (action === 'repeat') {
        this.cb.onControl('repeat', { repeatMode: nextRepeatMode(this.current?.repeatMode) })
      } else {
        this.cb.onControl(action)
      }
    })

    const bars = this.root.querySelectorAll<HTMLElement>('.m-progress')
    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!
      bar.addEventListener('pointerdown', (event) => {
        if (!this.current?.capabilities.canSeek) return
        this.dragging = true
        this.activeBar = bar
        bar.classList.add('dragging')
        try {
          bar.setPointerCapture(event.pointerId)
        } catch {
          // Sin captura sigue con los eventos normales.
        }
        bar.focus({ preventScroll: true })
        this.previewDrag(bar, event.clientX)
        event.preventDefault()
      })
      bar.addEventListener('pointermove', (event) => {
        if (this.dragging && this.activeBar === bar) this.previewDrag(bar, event.clientX)
      })
      bar.addEventListener('pointerup', () => {
        if (this.activeBar === bar) this.endDrag(true)
      })
      bar.addEventListener('pointercancel', () => {
        if (this.activeBar === bar) this.endDrag(false)
      })
      bar.addEventListener('keydown', (event) => {
        if (!this.current || !this.current.capabilities.canSeek) return
        const basePos = this.queuedKeySeekPos ?? interpolatePosition(this.current, Date.now())
        const dur = this.current.timeline.durationSec
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          event.stopPropagation()
          this.scheduleKeySeek(basePos - 5, dur)
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          event.stopPropagation()
          this.scheduleKeySeek(basePos + 5, dur)
        } else if (event.key === 'Home') {
          event.preventDefault()
          event.stopPropagation()
          if (!event.repeat) this.scheduleKeySeek(0, dur)
        } else if (event.key === 'End' && dur > 0) {
          event.preventDefault()
          event.stopPropagation()
          if (!event.repeat) this.scheduleKeySeek(dur, dur)
        }
      })
    }

    // Rueda sobre el control de volumen (ícono o slider): pasos de 5%.
    const volRows = this.root.querySelectorAll<HTMLElement>('[data-vol-row]')
    for (let i = 0; i < volRows.length; i += 1) {
      volRows[i]!.addEventListener(
        'wheel',
        (event) => {
          if (event.deltaY === 0 || event.ctrlKey) return
          event.preventDefault()
          this.stepVolume(event.deltaY < 0 ? VOLUME_STEP_SMALL : -VOLUME_STEP_SMALL)
        },
        { passive: false }
      )
    }

    const sliders = this.root.querySelectorAll<HTMLElement>('.vol-slider')
    for (let i = 0; i < sliders.length; i += 1) {
      const slider = sliders[i]!
      slider.addEventListener('pointerdown', (event) => {
        if (!this.current || !this.volumeSupported(this.current)) return
        this.volumeDragging = true
        this.volActiveSlider = slider
        slider.classList.add('dragging')
        try {
          slider.setPointerCapture(event.pointerId)
        } catch {
          // Sin captura sigue con los eventos normales.
        }
        slider.focus({ preventScroll: true })
        this.previewVolume(slider, event.clientX)
        event.preventDefault()
      })
      slider.addEventListener('pointermove', (event) => {
        if (this.volumeDragging && this.volActiveSlider === slider) this.previewVolume(slider, event.clientX)
      })
      slider.addEventListener('pointerup', () => {
        if (this.volActiveSlider === slider) this.endVolumeDrag(true)
      })
      slider.addEventListener('pointercancel', () => {
        if (this.volActiveSlider === slider) this.endVolumeDrag(true)
      })
      slider.addEventListener('keydown', (event) => {
        if (!this.current || !this.volumeSupported(this.current)) return
        if (event.ctrlKey || event.metaKey || event.altKey) return
        let delta: number | null = null
        let absolute: number | null = null
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') delta = -VOLUME_STEP_SMALL
        else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') delta = VOLUME_STEP_SMALL
        else if (event.key === 'PageDown') delta = -VOLUME_STEP_LARGE
        else if (event.key === 'PageUp') delta = VOLUME_STEP_LARGE
        else if (event.key === 'Home') absolute = 0
        else if (event.key === 'End') absolute = 1
        if (delta === null && absolute === null) return
        event.preventDefault()
        event.stopPropagation()
        if (absolute !== null) this.applyLocalVolume(this.current, absolute, false)
        else this.stepVolume(delta as number)
      })
    }
  }
}
