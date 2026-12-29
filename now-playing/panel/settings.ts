// Hoja de Ajustes estilo macOS dentro del mismo panel: Apariencia (con selector visual de 5 temas),
// Música, Sistema, Barra de estado y Restablecer valores. Aplica al instante y persiste.
import type {
  ControlCenterPrefs,
  DensityMode,
  GraphColorMode,
  GraphStyle,
  MusicBarFormat,
  PartialControlCenterPrefs,
  SystemIntervalSec,
  ThemeId
} from '../src/core/prefs.ts'

export type SettingsCallbacks = {
  onClose: () => void
  onChange: (patch: PartialControlCenterPrefs) => void
  onReset: () => void
}

export class SettingsView {
  private readonly root: HTMLElement
  private readonly cb: SettingsCallbacks
  private open = false
  private prefs: ControlCenterPrefs | null = null

  constructor(root: HTMLElement, cb: SettingsCallbacks) {
    this.root = root
    this.cb = cb
    this.bindEvents()
  }

  get isOpen(): boolean {
    return this.open
  }

  setOpen(open: boolean): void {
    this.open = open
    this.root.hidden = !open
    if (open && this.prefs) this.syncControls(this.prefs)
  }

  setPrefs(prefs: ControlCenterPrefs): void {
    this.prefs = prefs
    this.syncControls(prefs)
  }

  private q<T extends HTMLElement = HTMLElement>(sel: string): T | null {
    return this.root.querySelector<T>(sel)
  }

  private setCheck(id: string, value: boolean): void {
    const input = this.q<HTMLInputElement>(`#${id}`)
    if (input) input.checked = value
  }

  private setSeg(group: string, value: string): void {
    const btns = this.root.querySelectorAll<HTMLButtonElement>(`[data-seg="${group}"]`)
    for (let i = 0; i < btns.length; i += 1) {
      const btn = btns[i]!
      const on = btn.dataset.val === value
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', String(on))
    }
  }

  private setDependentDisabled(depKey: string, disabled: boolean): void {
    const rows = this.root.querySelectorAll<HTMLElement>(`[data-dep="${depKey}"]`)
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!
      row.classList.toggle('is-disabled', disabled)
      row.setAttribute('aria-disabled', String(disabled))
      const controls = row.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')
      for (let j = 0; j < controls.length; j += 1) {
        controls[j]!.disabled = disabled
      }
    }
  }

  private syncControls(p: ControlCenterPrefs): void {
    // Selector visual de temas
    const cards = this.root.querySelectorAll<HTMLButtonElement>('[data-pick-theme]')
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i]!
      const on = card.dataset.pickTheme === p.appearance.theme
      card.classList.toggle('on', on)
      card.setAttribute('aria-pressed', String(on))
    }

    this.setSeg('graphStyle', p.appearance.graphStyle)
    this.setSeg('graphColor', p.appearance.graphColor)
    this.setSeg('density', p.appearance.density)
    this.setCheck('set-cover-backdrop', p.appearance.coverBackdrop)

    this.setCheck('set-music-panel', p.music.showInPanel)

    this.setCheck('set-sys-panel', p.system.showInPanel)
    this.setSeg('intervalSec', String(p.system.intervalSec))
    this.setCheck('set-card-cpu', p.system.cards.cpu)
    this.setCheck('set-card-mem', p.system.cards.memory)
    this.setCheck('set-card-gpu', p.system.cards.gpu)
    this.setCheck('set-card-net', p.system.cards.network)
    this.setCheck('set-card-disk', p.system.cards.disk)
    this.setCheck('set-card-procs', p.system.cards.processes)
    this.setDependentDisabled('sys-panel', !p.system.showInPanel)

    this.setCheck('set-music-bar', p.music.showInStatusBar)
    this.setSeg('musicBarFormat', p.music.statusBarFormat)
    this.setDependentDisabled('music-bar', !p.music.showInStatusBar)

    this.setCheck('set-sys-bar', p.system.showInStatusBar)
    this.setCheck('set-bar-cpu', p.system.statusBarMetrics.cpu)
    this.setCheck('set-bar-ram', p.system.statusBarMetrics.ram)
    this.setCheck('set-bar-gpu', p.system.statusBarMetrics.gpu)
    this.setCheck('set-bar-net', p.system.statusBarMetrics.net)
    this.setDependentDisabled('sys-bar', !p.system.showInStatusBar)
  }

  private bindEvents(): void {
    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('[data-settings-close]')) {
        this.cb.onClose()
        return
      }
      if (target.closest('[data-settings-reset]')) {
        this.cb.onReset()
        return
      }
      const themeBtn = target.closest<HTMLButtonElement>('[data-pick-theme]')
      if (themeBtn) {
        const theme = themeBtn.dataset.pickTheme as ThemeId | undefined
        if (theme) this.cb.onChange({ appearance: { theme } })
        return
      }
      const segBtn = target.closest<HTMLButtonElement>('[data-seg]')
      if (segBtn) {
        const group = segBtn.dataset.seg
        const val = segBtn.dataset.val ?? ''
        if (group === 'graphStyle') this.cb.onChange({ appearance: { graphStyle: val as GraphStyle } })
        else if (group === 'graphColor') this.cb.onChange({ appearance: { graphColor: val as GraphColorMode } })
        else if (group === 'density') this.cb.onChange({ appearance: { density: val as DensityMode } })
        else if (group === 'intervalSec') this.cb.onChange({ system: { intervalSec: Number(val) as SystemIntervalSec } })
        else if (group === 'musicBarFormat') this.cb.onChange({ music: { statusBarFormat: val as MusicBarFormat } })
      }
    })

    const bindCheck = (id: string, build: (checked: boolean) => PartialControlCenterPrefs) => {
      const el = this.q<HTMLInputElement>(`#${id}`)
      el?.addEventListener('change', () => this.cb.onChange(build(el.checked)))
    }

    bindCheck('set-cover-backdrop', (v) => ({ appearance: { coverBackdrop: v } }))
    bindCheck('set-music-panel', (v) => ({ music: { showInPanel: v } }))
    bindCheck('set-sys-panel', (v) => ({ system: { showInPanel: v } }))

    bindCheck('set-card-cpu', (v) => ({ system: { cards: { cpu: v } } }))
    bindCheck('set-card-mem', (v) => ({ system: { cards: { memory: v } } }))
    bindCheck('set-card-gpu', (v) => ({ system: { cards: { gpu: v } } }))
    bindCheck('set-card-net', (v) => ({ system: { cards: { network: v } } }))
    bindCheck('set-card-disk', (v) => ({ system: { cards: { disk: v } } }))
    bindCheck('set-card-procs', (v) => ({ system: { cards: { processes: v } } }))

    bindCheck('set-music-bar', (v) => ({ music: { showInStatusBar: v } }))
    bindCheck('set-sys-bar', (v) => ({ system: { showInStatusBar: v } }))
    bindCheck('set-bar-cpu', (v) => ({ system: { statusBarMetrics: { cpu: v } } }))
    bindCheck('set-bar-ram', (v) => ({ system: { statusBarMetrics: { ram: v } } }))
    bindCheck('set-bar-gpu', (v) => ({ system: { statusBarMetrics: { gpu: v } } }))
    bindCheck('set-bar-net', (v) => ({ system: { statusBarMetrics: { net: v } } }))
  }
}
