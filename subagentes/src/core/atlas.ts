import { folderName } from './text.ts'

export type Repo = { id: string; path: string; name: string }
export type Workspace = { id: string; key: string; repoId: string; path: string }
export type Location = { project: string; workspace: string }

const normal = (path: string): string => path.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()

/**
 * A qué proyecto pertenece un workspace o una carpeta, con el nombre que se ve en Orca. Todos los
 * worktrees de un repositorio son el mismo proyecto, incluso los que ya se borraron.
 */
export class Atlas {
  private readonly repos: Map<string, Repo>
  private readonly spaces: Map<string, Workspace>
  /** Carpetas conocidas, de la más profunda a la más general. */
  private readonly roots: { path: string; repo: Repo }[]

  constructor(repos: readonly Repo[] = [], workspaces: readonly Workspace[] = []) {
    this.repos = new Map(repos.map((repo) => [repo.id, repo]))
    this.spaces = new Map(workspaces.flatMap((space) => [space.id, space.key].filter(Boolean).map((id) => [id, space])))
    this.roots = [...repos.map((repo) => ({ path: repo.path, repo })), ...workspaces.flatMap((space) => {
      const repo = this.repos.get(space.repoId)
      return repo ? [{ path: space.path, repo }] : []
    })].sort((a, b) => b.path.length - a.path.length)
  }

  knows(place: string): boolean {
    return this.spaces.has(place)
  }

  /** `place` es un id de workspace (`<repo>::<carpeta>`) o una carpeta. */
  locate(place: string, fallback = ''): Location {
    const space = this.spaces.get(place)
    const [head = '', tail] = place.split('::')
    const path = space?.path ?? tail ?? place
    const repo = this.repos.get(space?.repoId ?? head)
    if (repo) return this.at(repo, path)
    const root = this.roots.find((item) => `${normal(path)}/`.startsWith(`${normal(item.path)}/`))
    if (root) return this.at(root.repo, root.path)
    return { project: fallback || folderName(path), workspace: '' }
  }

  /** Proyecto por cada forma en que Orca nombra a un workspace. */
  projects(): Record<string, string> {
    const named: Record<string, string> = {}
    for (const [id, repo] of this.repos) named[id] = repo.name
    for (const [id, space] of this.spaces) named[id] = this.locate(space.id).project
    return named
  }

  private at(repo: Repo, path: string): Location {
    return { project: repo.name, workspace: normal(path) === normal(repo.path) ? '' : folderName(path) }
  }
}
