import type { Provider, Source } from './model.ts'

// Convierte prompts, modelos y fechas crudas en algo corto y legible.

export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${cut.slice(0, space > max * 0.6 ? space : max).trimEnd()}…`
}

/** Quita marcas de Markdown y junta los espacios. */
export function plain(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/[*`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const GOAL =
  /^#{1,6}[ \t]*(?:goal|objective|task|objetivo|meta|tarea)s?[ \t]*:?[ \t]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|(?![\s\S]))/im

/** Para qué se lanzó: la sección "Goal"/"Objetivo" si el prompt la tiene; si no, su comienzo. */
export function purposeOf(prompt: string, title: string, max = 700): string {
  const goal = plain(GOAL.exec(prompt)?.[1] ?? '')
  if (goal) return clip(goal, max)
  const text = plain(prompt)
  const name = plain(title)
  const rest = name && text.startsWith(name) ? text.slice(name.length).replace(/^[\s.:–—-]+/, '') : text
  return clip(rest, max)
}

export function modelName(model: string | null | undefined, effort?: string | null): string {
  if (!model) return effort ?? ''
  const [path = '', variant] = model.split('#')
  const id = path.slice(path.lastIndexOf('/') + 1)
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  const name = claude
    ? `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
    : id
  const level = effort ?? variant
  return level ? `${name} ${level}` : name
}

const AGENTS: Record<string, string> = {
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
  'command-code': 'Command Code',
  copilot: 'Copilot',
  cursor: 'Cursor',
  freebuff: 'Freebuff',
  gemini: 'Gemini',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  opencode2: 'OpenCode 2',
  pi: 'Pi'
}

export const agentName = (agent: string | null | undefined): string =>
  agent ? (AGENTS[agent.trim().toLowerCase()] ?? agent) : 'Agente'

export const PROVIDER_LABEL: Record<Provider, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini',
  copilot: 'Copilot',
  other: 'Otro'
}

export function providerOf(
  agent: string | null | undefined,
  model?: string | null,
  source?: Source
): Provider {
  const raw = (agent ?? '').trim().toLowerCase()
  if (raw.startsWith('claude')) return 'claude'
  if (raw === 'antigravity' || raw === 'agy') return 'antigravity'
  if (raw.startsWith('opencode')) return 'opencode'
  if (raw.startsWith('codex')) return 'codex'
  if (raw.startsWith('cursor')) return 'cursor'
  if (raw.startsWith('gemini')) return 'gemini'
  if (raw.startsWith('copilot')) return 'copilot'
  if (source === 'claude') return 'claude'

  const m = (model ?? '').trim().toLowerCase()
  if (!m) return 'other'
  if (m.startsWith('claude') || /^(?:haiku|sonnet|opus)\b/.test(m)) return 'claude'
  if (m.startsWith('opencode/')) return 'opencode'
  if (/^gemini-(?:helium|neon|carbon|hydrogen)\b/.test(m)) return 'antigravity'
  if (m.startsWith('gemini')) return 'gemini'
  if (m.startsWith('codex') || /^gpt-\d/.test(m)) return 'codex'
  return 'other'
}

/** Orca mezcla ISO y `YYYY-MM-DD HH:MM:SS`; el segundo también es UTC aunque no lo diga. */
export function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(value) ? `${value.replace(' ', 'T')}Z` : value)
  return Number.isNaN(ms) ? null : ms
}

/** Última carpeta de una ruta de Windows o Unix. */
export const folderName = (path: string): string => path.split(/[\\/]+/).filter(Boolean).at(-1) ?? ''

/**
 * Huella de un chat de Orca. Su panel lleva un UUID y su carpeta (`chat-scratch/<id>`) el mismo
 * número sin guiones, salvo los dos dígitos que el formato UUID reserva: comparar sin ellos los une.
 */
export function chatPrint(id: string): string {
  const hex = id.replace(/-/g, '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(hex) ? hex.slice(0, 12) + hex.slice(13, 16) + hex.slice(17) : ''
}
