// El CLI oficial de Orca, siempre con subcomandos de consulta.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type Json = Record<string, any>
/** Ejecuta un subcomando del CLI de Orca y devuelve su `result`. */
export type RunOrca = (args: string[]) => Promise<Json>

/** El CLI que viene con el Orca que ejecuta este plugin; si no aparece, el del PATH. */
function orcaCli(): string {
  const file = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const roots = [process.cwd(), dirname(process.execPath)]
  return roots.map((root) => join(root, 'resources', 'bin', file)).find((path) => existsSync(path)) ?? 'orca'
}

function execOrca(program: string, args: string[]): Promise<Json> {
  // Orca arranca los plugins con esta variable; heredada, el CLI arrancaría como Node pelado.
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { env, windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        try {
          const answer = JSON.parse(stdout) as Json
          if (answer.ok) resolve(answer.result)
          else reject(new Error(String(answer.error?.message ?? 'Orca rechazó la consulta')))
        } catch {
          reject(error ?? new Error('Orca respondió algo que no es JSON'))
        }
      }
    )
  })
}

export function orcaRunner(program = orcaCli()): RunOrca {
  return (args) => execOrca(program, [...args, '--json'])
}

export function orchestrationRunner(run = orcaRunner()): RunOrca {
  return (args) => run(['orchestration', ...args, '--full'])
}

/**
 * Cambia cuando Orca escribe en una de sus bases. Mira solo tamaño y fecha, nunca el contenido:
 * sirve para no lanzar procesos cuando no pasó nada.
 */
export async function databaseStamp(name: string, userData = process.env.ORCA_USER_DATA_PATH): Promise<string> {
  if (!userData) return ''
  const files = [name, `${name}-wal`].map((file) => join(userData, file))
  const stamps = files.map((file) => stat(file).then((s) => `${s.size}:${s.mtimeMs}`, () => ''))
  return (await Promise.all(stamps)).join('|')
}
