import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, test } from 'orca/testing'
import { chatPrint } from '../src/core/text.ts'
import { ClaudeSubagents } from '../src/sources/claude-subagents.ts'

let root = ''
let folder = ''
const meta = { agentType: 'web-fetch', description: 'Leer la guía', model: 'claude-haiku-5-5', spawnDepth: 1 }
const start = new Date().toISOString()
const opening = { timestamp: start, cwd: 'D:\\PROYECTOS\\web', message: { content: 'Read the page and summarize' } }
const closing = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'La guía dice **sí**.' }] } }
const lines = (...items: unknown[]) => items.map((item) => `${JSON.stringify(item)}\n`).join('')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'subagentes-'))
  folder = join(root, 'proyecto', 'sesion', 'subagents')
  await mkdir(folder, { recursive: true })
  await writeFile(
    join(root, 'proyecto', 'sesion.jsonl'),
    lines({ type: 'ai-title', aiTitle: 'Viejo' }, { type: 'ai-title', aiTitle: 'Plugin "lindo"' })
  )
})
afterEach(() => rm(root, { recursive: true, force: true }))

test('sigue a un subagente desde que aparece hasta que termina', async () => {
  const source = new ClaudeSubagents([root])
  assert.deepEqual(await source.read(), { agents: [], launchers: [] })

  await writeFile(join(folder, 'agent-1.jsonl'), lines(opening))
  await writeFile(join(folder, 'agent-1.meta.json'), JSON.stringify(meta))
  const running = await source.read()
  assert.deepEqual(running.launchers, [
    {
      id: 'sesion',
      source: 'claude',
      title: 'Plugin "lindo"',
      provider: 'claude',
      agent: 'Claude',
      place: 'D:\\PROYECTOS\\web',
      session: '',
      print: ''
    }
  ])
  assert.deepEqual(running.agents, [
    {
      id: 'agent-1',
      source: 'claude',
      orchestratorId: 'sesion',
      title: 'Leer la guía',
      purpose: 'Read the page and summarize',
      agent: 'web-fetch',
      provider: 'claude',
      model: 'Haiku 5.5',
      state: 'running',
      startedAt: Date.parse(start),
      endedAt: null,
      report: '',
      depth: 1
    }
  ])

  await writeFile(join(folder, 'agent-1.jsonl'), lines(opening, closing))
  await writeFile(join(folder, 'agent-1.meta.json'), JSON.stringify({ ...meta, finished: true }))
  const done = (await source.read()).agents[0]!
  assert.equal(done.state, 'done')
  assert.equal(done.report, 'La guía dice sí.')
  assert.ok(done.endedAt! >= done.startedAt)
})

test('si quedó mudo mucho tiempo, no figura como corriendo', async () => {
  await writeFile(join(folder, 'agent-1.jsonl'), lines(opening))
  await writeFile(join(folder, 'agent-1.meta.json'), JSON.stringify(meta))
  const old = new Date(Date.now() - 20 * 60_000)
  for (const file of ['agent-1.jsonl', 'agent-1.meta.json']) await utimes(join(folder, file), old, old)
  const agent = (await new ClaudeSubagents([root]).read()).agents[0]!
  assert.equal(agent.state, 'unknown')
  assert.equal(agent.endedAt, Math.round((await stat(join(folder, 'agent-1.jsonl'))).mtimeMs))
})

test('un archivo a medio escribir no rompe al resto', async () => {
  await writeFile(join(folder, 'agent-1.meta.json'), '{"agentType":')
  await writeFile(join(folder, 'agent-2.jsonl'), lines(opening))
  await writeFile(join(folder, 'agent-2.meta.json'), JSON.stringify(meta))
  const source = new ClaudeSubagents([root, join(root, 'no-existe')])
  assert.deepEqual((await source.read()).agents.map((agent) => agent.id), ['agent-2'])
})

test('reconoce el chat de Orca por la carpeta que Claude anota al empezar', async () => {
  const environment = (folders: string[]) => ({
    attachment: { type: 'environment', snapshot: { additionalWorkingDirectories: folders } }
  })
  const chat = 'C:\\orca\\chat-scratch\\aaaabbbbcccc7ddd1eeeffff00001111'
  await writeFile(join(folder, 'agent-1.jsonl'), lines(opening))
  await writeFile(join(folder, 'agent-1.meta.json'), JSON.stringify(meta))
  const source = new ClaudeSubagents([root])
  const print = async () => (await source.read()).launchers[0]!.print
  assert.equal(await print(), '')

  // Lo anota después de los hooks de inicio, y nombrar otra carpeta en la charla no cuenta.
  const other = { type: 'user', message: { content: 'mirá chat-scratch/ffffffffffffffffffffffffffffffff' } }
  await writeFile(join(root, 'proyecto', 'sesion.jsonl'), lines(other, environment(['D:\\otra', chat])))
  assert.equal(await print(), chatPrint('aaaabbbb-cccc-4ddd-8eee-ffff00001111'))
})
