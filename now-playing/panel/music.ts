// Módulo de vista y controles de Música (modo compacto y modo detallado, sin librerías externas).
// Todo texto proveniente de apps de Windows se escribe siempre con textContent.
import type { ControlAction, MediaSession, NowPlayingSnapshot, RecentTrack, RepeatMode } from '../src/core/model.ts'
import { interpolatePosition, nextRepeatMode } from '../src/core/state.ts'
import { activeOf, formatClock, formatRecentAgo, progressRatio, secondaryLine, STATUS_LABEL } from './view.ts'

const THUMBNAIL_RE = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i
const UNSUPPORTED_RE = /Windows \(SMTC\)/
const SEEK_KEY_THROTTLE_MS = 200

export type MusicCallbacks = {
  onControl: (action: ControlAction, extra?: { positionSec?: number; shuffle?: boolean; repeatMode?: RepeatMode }) => void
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
      this.applyBackdrop(null)
      loadingEl.hidden = false
      this.syncProgressTimer()
      return
    }

    this.current = activeOf(this.snapshot)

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
  }
}
