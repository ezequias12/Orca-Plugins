import type { Agent, Provider, Snapshot, WatchOutput } from '../src/core/model.ts'
import { PROVIDER_LABEL } from '../src/core/text.ts'
import {
  ago,
  board,
  CHAT_LABEL,
  clock,
  currentProject,
  duration,
  firstRows,
  history,
  historyProviders,
  joined,
  past,
  STATE_LABEL,
  subagentRole,
  type Card,
  type Focus,
  type ProjectHistory,
  type Talk
} from './view.ts'

const PAGE = 10
const byId = (id: string): HTMLElement => document.getElementById(id)!

let snapshot: Snapshot | null = null
let offline = false
let focus: Focus | null = null
let onlyCurrent = false
let providerFilter: Provider | null = null
const openedRows = new Set<string>()
/** Lo que la persona abrió o cerró a mano; el resto sigue la regla: solo el proyecto actual. */
const toggled = new Map<string, boolean>()
const limits = new Map<string, number>()

/** Los textos vienen de prompts: siempre entran como texto, nunca como HTML. */
function el(tag: string, className = '', text = ''): HTMLElement {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function button(className: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className) as HTMLButtonElement
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

const find = (node: HTMLElement, selector: string): HTMLElement => node.querySelector<HTMLElement>(selector)!

function setText(node: Element | null, text: string): void {
  if (node && node.textContent !== text) node.textContent = text
}

/** Etiqueta de color por proveedor (`Claude` naranja, `Antigravity` azul, `OpenCode` gris, etc.). */
function providerTag(provider: Provider, label: string): HTMLElement {
  const tag = el('span', 'tag')
  tag.dataset.provider = provider
  const dot = el('span', 'swatch')
  dot.setAttribute('aria-hidden', 'true')
  tag.append(dot, el('span', 'tag-text', label))
  return tag
}

function runnerLabel(agent: Agent): string {
  if (agent.source === 'claude') return PROVIDER_LABEL.claude
  if (agent.agent) return agent.agent
  return agent.provider !== 'other' ? PROVIDER_LABEL[agent.provider] : ''
}

/** Quién lo ejecuta: proveedor, rol interno y modelo. */
function runnerTags(agent: Agent): HTMLElement[] {
  const label = runnerLabel(agent)
  const role = subagentRole(agent)
  return [
    ...(label ? [providerTag(agent.provider, label)] : []),
    ...(role ? [el('span', 'chip-subtle', role)] : []),
    ...(agent.model ? [el('span', 'chip-model', agent.model)] : [])
  ]
}

/** Actualiza los hijos por clave: lo que sigue igual no se toca y solo lo nuevo se anima. */
function reconcile<T>(
  parent: HTMLElement,
  items: readonly T[],
  key: (item: T) => string,
  create: (item: T) => HTMLElement,
  update: (node: HTMLElement, item: T) => void
): void {
  const old = new Map([...parent.children].map((node) => [(node as HTMLElement).dataset.key!, node as HTMLElement]))
  items.forEach((item, index) => {
    const id = key(item)
    let node = old.get(id)
    old.delete(id)
    if (!node) {
      node = create(item)
      node.dataset.key = id
    }
    update(node, item)
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null)
  })
  for (const node of old.values()) node.remove()
}

// Orquestadores ------------------------------------------------------------------------------

function createCard(): HTMLElement {
  const card = el('article', 'card')
  const head = el('header', 'card-head')
  const emblem = el('span', 'emblem')
  emblem.setAttribute('aria-hidden', 'true')
  const names = el('div', 'card-names')
  names.append(el('h3', 'clamp-2'), el('p', 'note'))
  head.append(emblem, names, el('span', 'chat-state'))
  card.append(head, el('ol', 'branch'))
  return card
}

function updateCard(node: HTMLElement, { orchestrator, agents, launched, slot }: Card): void {
  node.dataset.provider = orchestrator.provider
  node.dataset.chat = orchestrator.chat ?? 'closed'
  setText(find(node, 'h3'), orchestrator.title)
  const total = launched === 1 ? '1 subagente' : `${launched} subagentes`
  setText(find(node, '.note'), joined(orchestrator.agent, orchestrator.workspace, launched ? total : ''))
  setText(find(node, '.chat-state'), orchestrator.chat ? CHAT_LABEL[orchestrator.chat] : '')
  const branch = find(node, '.branch')
  branch.hidden = agents.length === 0 && !slot
  // El lugar vacío y el subagente comparten la rama: el que llega ocupa ese mismo lugar.
  reconcile<Agent | null>(
    branch,
    agents.length > 0 ? agents : slot ? [null] : [],
    (agent) => agent?.id ?? 'slot',
    (agent) => (agent ? createLive() : createSlot()),
    (item, agent) => agent && updateLive(item, agent)
  )
}

function createSlot(): HTMLElement {
  const item = el('li', 'twig')
  item.append(el('p', 'slot', 'Esperando subagentes'))
  return item
}

function createLive(): HTMLElement {
  const item = el('li', 'twig live')
  const body = el('div', 'live-body')
  const top = el('div', 'top')
  const dot = el('span', 'dot')
  dot.setAttribute('role', 'img')
  top.append(dot, el('strong', 'clamp-2'), el('time', 'clock'))
  body.append(top, el('p', 'purpose clamp-3'), el('p', 'report clamp-2'), el('div', 'badges'))
  item.append(body)
  return item
}

function updateLive(node: HTMLElement, agent: Agent): void {
  node.dataset.state = agent.state
  node.dataset.provider = agent.provider
  node.classList.toggle('nested', agent.depth > 1)
  find(node, '.dot').setAttribute('aria-label', STATE_LABEL[agent.state])
  setText(find(node, 'strong'), agent.title)
  setText(find(node, '.purpose'), agent.purpose)
  setText(find(node, '.report'), agent.report)
  const waiting = agent.state === 'waiting' ? [el('span', 'chip-wait', STATE_LABEL.waiting)] : []
  find(node, '.badges').replaceChildren(...waiting, ...runnerTags(agent))
  find(node, '.clock').dataset.since = String(agent.startedAt)
}

const renderCards = (parent: HTMLElement, cards: readonly Card[]): void =>
  reconcile(parent, cards, (card) => card.orchestrator.id, createCard, updateCard)

function createProject(): HTMLElement {
  const group = el('div', 'project')
  group.append(el('p', 'project-name'), el('div', 'cards'))
  return group
}

// Historial ----------------------------------------------------------------------------------

const isOpen = (group: ProjectHistory, current: string): boolean =>
  toggled.get(group.project) ?? (onlyCurrent || group.project.toLowerCase() === current.toLowerCase())

function createHistory({ project }: ProjectHistory): HTMLElement {
  const group = el('section', 'past-project')
  const head = button('past-head', () => {
    toggled.set(project, head.getAttribute('aria-expanded') !== 'true')
    render()
  })
  const chevron = el('span', 'chevron')
  chevron.setAttribute('aria-hidden', 'true')
  head.append(chevron, el('span', 'past-name'), el('span', 'past-total'), el('time', 'ago'))
  const more = button('more', () => {
    limits.set(project, (limits.get(project) ?? PAGE) + PAGE)
    render()
  })
  const body = el('div', 'past-body')
  body.append(el('div', 'talks'), more)
  group.append(head, body)
  return group
}

function updateHistory(node: HTMLElement, group: ProjectHistory, current: string): void {
  const open = isOpen(group, current)
  find(node, '.past-head').setAttribute('aria-expanded', String(open))
  setText(find(node, '.past-name'), group.project || 'Sin proyecto')
  setText(find(node, '.past-total'), String(group.total))
  find(node, '.past-head .ago').dataset.at = String(group.last)
  find(node, '.past-body').hidden = !open
  const limit = open ? (limits.get(group.project) ?? PAGE) : 0
  reconcile(find(node, '.talks'), firstRows(group.talks, limit), (talk) => talk.orchestrator.id, createTalk, updateTalk)
  const rest = group.total - limit
  const more = find(node, '.more')
  more.hidden = rest <= 0
  setText(more, `Ver ${Math.min(rest, PAGE)} más`)
}

function createTalk(): HTMLElement {
  const talk = el('div', 'talk')
  const head = el('div', 'talk-head')
  const dot = el('span', 'swatch')
  dot.setAttribute('aria-hidden', 'true')
  head.append(dot, el('h4'), el('span', 'talk-agent'))
  talk.append(head, el('div', 'rows'))
  return talk
}

function updateTalk(node: HTMLElement, { orchestrator, agents }: Talk): void {
  const head = find(node, '.talk-head')
  head.dataset.provider = orchestrator.provider
  setText(find(node, 'h4'), orchestrator.title)
  find(node, 'h4').title = orchestrator.title
  setText(find(node, '.talk-agent'), joined(orchestrator.agent, orchestrator.workspace))
  reconcile(find(node, '.rows'), agents, (agent) => agent.id, createPast, updatePast)
}

function createPast(agent: Agent): HTMLElement {
  const item = el('article', 'past')
  const row = button('row', () => {
    if (!openedRows.delete(agent.id)) openedRows.add(agent.id)
    render()
  })
  const mark = el('span', 'mark')
  mark.setAttribute('role', 'img')
  const main = el('div', 'row-main')
  const head = el('div', 'row-head')
  const times = el('span', 'row-times')
  times.append(el('span', 'dur'), el('time', 'ago'))
  head.append(el('span', 'name'), times)
  main.append(head, el('div', 'badges'))
  row.append(mark, main)
  item.append(row)
  return item
}

function updatePast(node: HTMLElement, agent: Agent): void {
  node.dataset.state = agent.state
  const open = openedRows.has(agent.id)
  find(node, '.row').setAttribute('aria-expanded', String(open))
  find(node, '.mark').setAttribute('aria-label', STATE_LABEL[agent.state])
  setText(find(node, '.name'), agent.title)
  const took = duration(agent)
  setText(find(node, '.dur'), took)
  find(node, '.ago').dataset.at = String(agent.startedAt)

  const state = agent.state === 'done' ? [] : [el('span', 'chip-state', STATE_LABEL[agent.state])]
  find(node, '.badges').replaceChildren(...state, ...runnerTags(agent))

  node.querySelector('.detail')?.remove()
  if (!open) return
  const detail = el('dl', 'detail')
  const add = (label: string, text: string) => {
    if (text) detail.append(el('dt', '', label), el('dd', '', text))
  }
  add('Para qué', agent.purpose)
  add(agent.state === 'done' ? 'Resultado' : 'Qué pasó', agent.report)
  const when =
    agent.startedAt > 0
      ? new Date(agent.startedAt).toLocaleString('es-AR', { dateStyle: 'medium', timeStyle: 'short' })
      : ''
  add('Cuándo', joined(when, took))
  node.append(detail)
}

// Filtros ------------------------------------------------------------------------------------

function renderFilters(providers: readonly Provider[]): void {
  if (providerFilter && !providers.includes(providerFilter)) providerFilter = null
  const bar = byId('filters')
  bar.hidden = providers.length < 2
  if (bar.hidden) return
  reconcile(
    bar,
    providers,
    (provider) => provider,
    (provider) => {
      const chip = button('filter-chip', () => {
        // Tocar el que ya está elegido vuelve a mostrar todos.
        providerFilter = providerFilter === provider ? null : provider
        render()
      })
      chip.dataset.provider = provider
      const dot = el('span', 'swatch')
      dot.setAttribute('aria-hidden', 'true')
      chip.append(dot, el('span', '', PROVIDER_LABEL[provider]))
      return chip
    },
    (chip, provider) => chip.setAttribute('aria-pressed', String(providerFilter === provider))
  )
}

// Dibujo -------------------------------------------------------------------------------------

function render(): void {
  renderProblem()
  const quiet = byId('quiet')
  if (!snapshot) {
    setText(byId('project'), 'Subagentes')
    quiet.hidden = false
    setText(quiet, offline ? 'Sin conexión con el plugin. Reintentando.' : 'Buscando orquestadores…')
    return
  }
  const project = currentProject(snapshot, focus)
  const { here, elsewhere } = board(snapshot, project)
  setText(byId('project'), project || 'Subagentes')
  setText(byId('project-note'), project ? 'Proyecto actual' : '')
  renderCards(byId('here'), here)
  quiet.hidden = here.length > 0
  setText(quiet, snapshot.loading ? 'Buscando orquestadores…' : 'No hay ningún chat abierto en este proyecto')

  byId('elsewhere-section').hidden = elsewhere.length === 0
  reconcile(
    byId('elsewhere'),
    elsewhere,
    (group) => group.project.toLowerCase(),
    createProject,
    (node, group) => {
      setText(find(node, '.project-name'), group.project || 'Sin proyecto')
      renderCards(find(node, '.cards'), group.cards)
    }
  )
  renderHistory(snapshot, project)
  tick()
}

function renderHistory(data: Snapshot, project: string): void {
  const finished = past(data)
  byId('history-section').hidden = finished.length === 0
  renderFilters(historyProviders(finished, new Map(data.orchestrators.map((item) => [item.id, item]))))
  byId('scope-current').setAttribute('aria-pressed', String(onlyCurrent))
  byId('scope-all').setAttribute('aria-pressed', String(!onlyCurrent))
  const groups = history(data, project, { provider: providerFilter, onlyCurrent })
  reconcile(byId('history'), groups, (group) => group.project.toLowerCase(), createHistory, (node, group) =>
    updateHistory(node, group, project)
  )
  byId('history-empty').hidden = groups.length > 0
  setText(byId('history-empty'), 'Ningún subagente coincide con estos filtros')
}

function renderProblem(): void {
  const text = offline
    ? 'El plugin no responde. Reintentando…'
    : (snapshot?.problems ?? []).map((problem) => `${problem}. Reintentando…`).join(' ')
  byId('problem').hidden = !text
  setText(byId('problem'), text)
}

/** Los relojes corren acá: el worker no manda nada mientras no haya novedades. */
function tick(): void {
  const now = Date.now()
  for (const node of document.querySelectorAll<HTMLElement>('.clock')) {
    setText(node, clock(now - Number(node.dataset.since)))
  }
  for (const node of document.querySelectorAll<HTMLElement>('.ago')) {
    setText(node, ago(Number(node.dataset.at), now))
  }
}

async function follow(): Promise<never> {
  let rev: string | null = null
  for (;;) {
    try {
      const answer = (await orca.plugin.request('watch', { rev }, { timeoutMs: 60_000 })) as unknown as WatchOutput
      rev = answer.rev
      const recovered = offline
      offline = false
      if (answer.snapshot) snapshot = answer.snapshot
      if (answer.snapshot || recovered) render()
    } catch (error) {
      console.warn('watch', error)
      offline = true
      render()
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
}

function scope(current: boolean): void {
  onlyCurrent = current
  toggled.clear()
  render()
}

byId('scope-current').addEventListener('click', () => scope(true))
byId('scope-all').addEventListener('click', () => scope(false))
// Orca avisa apenas se escucha y con cada cambio de workspace. También avisa por sus terminales.
orca.on('workspace.changed', ({ context }) => {
  const same = focus?.workspaceId === context?.workspaceId && focus?.displayName === context?.displayName
  if (same) return
  focus = context
  render()
})
render()
setInterval(tick, 1000)
void follow()
