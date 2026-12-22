// Subagentes nativos de Claude Code. Cada uno deja en
// <config>/projects/<proyecto>/<sesión>/subagents/ un agent-*.meta.json y su transcripción.
import type { Dirent } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Agent, Launcher, SourceData } from '../core/model.ts'
import { chatPrint, clip, modelName, plain, purposeOf, timeOf } from '../core/text.ts'

type Json = Record<string, any>

const DAY = 86_400_000
const HISTORY = 30 * DAY
/** Sin escribir nada por más de esto, se da por cortado: ninguna herramienta calla tanto. */
const SILENCE = 15 * 60_000
const TITLE_EVERY = 10_000
const HEAD = 256 * 1024
const TAIL = 128 * 1024
/** Hasta dónde se busca el entorno de la conversación: los hooks de inicio pueden ocupar bastante. */
const OPENING = 1024 * 1024

type Known = { agent: Agent; cwd: string; finished: boolean; stamp: number }

export class ClaudeSubagents {
  private readonly roots: string[]
  private readonly now: () => number
  private readonly known = new Map<string, Known>()
  private readonly titles = new Map<string, { title: string; readAt: number }>()
  private readonly prints = new Map<string, { print: string; size: number; final: boolean }>()

  constructor(roots: string[], now: () => number = Date.now) {
    this.roots = roots
    this.now = now
  }

  async read(): Promise<SourceData> {
    const agents: Agent[] = []
    const launchers: Launcher[] = []
    for (const root of this.roots) {
      for (const project of await folders(root)) {
        const projectPath = join(root, project)
        const sessions = await Promise.all(
          (await folders(projectPath)).map((session) => this.session(projectPath, session))
        )
        for (const session of sessions) {
          if (!session) continue
          agents.push(...session.agents)
          launchers.push(session.launcher)
        }
      }
    }
    return { agents, launchers }
  }

  private async session(
    projectPath: string,
    session: string
  ): Promise<{ agents: Agent[]; launcher: Launcher } | null> {
    const folder = join(projectPath, session, 'subagents')
    const metas = (await list(folder)).filter((entry) => entry.isFile() && entry.name.endsWith('.meta.json'))
    const found = (
      await Promise.all(metas.map((meta) => this.agent(folder, meta.name, session).catch(() => null)))
    ).filter((known) => known !== null)
    if (found.length === 0) return null
    const transcript = `${join(projectPath, session)}.jsonl`
    return {
      agents: found.map((known) => known.agent),
      launcher: {
        id: session,
        source: 'claude',
        title: await this.title(transcript),
        provider: 'claude',
        agent: 'Claude',
        place: found.find((known) => known.cwd)?.cwd ?? '',
        session: '',
        print: await this.print(transcript)
      }
    }
  }

  private async agent(folder: string, metaName: string, session: string): Promise<Known | null> {
    const metaPath = join(folder, metaName)
    const written = (await stat(metaPath)).mtimeMs
    if (this.now() - written > HISTORY) return null
    const known = this.known.get(metaPath)
    if (known?.finished && known.stamp === written) return known

    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Json
    const transcript = metaPath.replace(/\.meta\.json$/, '.jsonl')
    const file = await stat(transcript).catch(() => null)
    const lastWrite = Math.round(Math.max(file?.mtimeMs ?? 0, written))
    const finished = meta.finished === true
    const state = finished ? 'done' : this.now() - lastWrite > SILENCE ? 'unknown' : 'running'

    // El comienzo no cambia: se lee una sola vez.
    const first = known?.agent.purpose ? null : await firstLine(transcript)
    const title = plain(String(meta.description ?? '')) || 'Subagente'
    const next: Known = {
      finished,
      stamp: written,
      cwd: known?.cwd || String(first?.cwd ?? ''),
      agent: {
        id: metaName.replace(/\.meta\.json$/, ''),
        source: 'claude',
        orchestratorId: session,
        title: clip(title, 160),
        purpose: known?.agent.purpose || purposeOf(textOf(first), title),
        agent: String(meta.agentType ?? 'Claude'),
        provider: 'claude',
        model: modelName(meta.model, meta.effort),
        state,
        startedAt: known?.agent.startedAt ?? timeOf(first?.timestamp) ?? Math.round(file?.birthtimeMs ?? written),
        endedAt: state === 'running' ? null : lastWrite,
        report: finished ? clip(plain(await lastText(transcript)), 500) : '',
        depth: Number(meta.spawnDepth ?? 1)
      }
    }
    // Sin la primera línea todavía no hay hora de inicio firme: se vuelve a intentar.
    if (first || known) this.known.set(metaPath, next)
    return next
  }

  /** El nombre que Claude le puso a la conversación; puede cambiar mientras avanza. */
  private async title(transcript: string): Promise<string> {
    const known = this.titles.get(transcript)
    if (known && this.now() - known.readAt < TITLE_EVERY) return known.title
    const text = await edges(transcript).catch(() => '')
    const pick = (type: string, field: string) =>
      [...text.matchAll(new RegExp(`"type":"${type}","${field}":("(?:[^"\\\\]|\\\\.)*")`, 'g'))].at(-1)?.[1]
    const raw = pick('custom-title', 'customTitle') ?? pick('ai-title', 'aiTitle')
    const title = raw ? clip(plain(String(JSON.parse(raw))), 160) : (known?.title ?? '')
    this.titles.set(transcript, { title, readAt: this.now() })
    return title
  }

  /**
   * A qué chat de Orca pertenece la conversación. Orca le da a cada chat una carpeta propia y Claude
   * la anota entre las suyas al empezar. Vacío si se abrió fuera de Orca o en una terminal.
   */
  private async print(transcript: string): Promise<string> {
    const known = this.prints.get(transcript)
    if (known?.final) return known.print
    const { size } = await stat(transcript).catch(() => ({ size: 0 }))
    if (known && known.size === size) return known.print
    const opening = await slice(transcript, 0, Math.min(size, OPENING)).catch(() => '')
    const line = opening.split('\n').find((text) => text.includes('"attachment":{"type":"environment"'))
    let print = ''
    try {
      const folders: unknown = line && JSON.parse(line).attachment.snapshot.additionalWorkingDirectories
      const ids = Array.isArray(folders) ? folders.map((path) => /chat-scratch[\\/]+([0-9a-f]{32})$/.exec(String(path))?.[1]) : []
      print = chatPrint(ids.find(Boolean) ?? '')
    } catch {
      // A medio escribir, o con otro formato: queda como una conversación suelta.
    }
    // Recién empezada puede no haberlo anotado todavía: se mira de nuevo si creció.
    this.prints.set(transcript, { print, size, final: Boolean(print) || size >= OPENING })
    return print
  }
}

const list = (path: string): Promise<Dirent[]> => readdir(path, { withFileTypes: true }).catch(() => [])
const folders = async (path: string): Promise<string[]> =>
  (await list(path)).filter((entry) => entry.isDirectory()).map((entry) => entry.name)

async function slice(path: string, start: number, length: number): Promise<string> {
  const file = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, start)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await file.close()
  }
}

/** Principio y final de una transcripción, que puede pesar muchos MB. */
async function edges(path: string): Promise<string> {
  const { size } = await stat(path)
  if (size <= HEAD + TAIL) return slice(path, 0, size)
  return `${await slice(path, 0, HEAD)}\n${await slice(path, size - TAIL, TAIL)}`
}

async function firstLine(path: string): Promise<Json | null> {
  try {
    const { size } = await stat(path)
    for (const length of [HEAD, 16 * HEAD]) {
      const text = await slice(path, 0, Math.min(size, length))
      const end = text.indexOf('\n')
      if (end > 0) return JSON.parse(text.slice(0, end)) as Json
    }
  } catch {
    // Recién creado o a medio escribir: se reintenta en la próxima lectura.
  }
  return null
}

/** Lo último que respondió el subagente. */
async function lastText(path: string): Promise<string> {
  try {
    const { size } = await stat(path)
    const lines = (await slice(path, Math.max(0, size - TAIL), Math.min(size, TAIL))).trimEnd().split('\n')
    for (const line of lines.reverse()) {
      if (!line.includes('"assistant"')) continue
      try {
        const text = textOf(JSON.parse(line) as Json)
        if (text) return text
      } catch {
        // La primera línea del tramo puede venir cortada.
      }
    }
  } catch {
    // Sin transcripción no hay resultado que mostrar.
  }
  return ''
}

function textOf(line: Json | null): string {
  const content = line?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part: Json) => (part?.type === 'text' ? [String(part.text)] : [])).join('\n')
}

/** `~/.claude`, más las carpetas de configuración que Orca haya visto usar (varias cuentas). */
export async function claudeRoots(userData = process.env.ORCA_USER_DATA_PATH): Promise<string[]> {
  const configs = new Set([join(homedir(), '.claude')])
  try {
    const seen: unknown = JSON.parse(await readFile(join(userData ?? '', 'claude-observed-config-dirs.json'), 'utf8'))
    if (Array.isArray(seen)) for (const path of seen) if (typeof path === 'string') configs.add(path)
  } catch {
    // Es opcional: sin ese archivo alcanza con la carpeta de siempre.
  }
  return [...configs].map((config) => join(config, 'projects'))
}
