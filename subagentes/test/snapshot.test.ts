import { assert, test } from 'orca/testing'
import { Atlas } from '../src/core/atlas.ts'
import type { Agent, Launcher, Session } from '../src/core/model.ts'
import { compose, type Readings } from '../src/core/snapshot.ts'

const agent = (id: string, orchestratorId: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: 'orca',
  orchestratorId,
  title: id,
  purpose: '',
  agent: '',
  provider: 'opencode',
  model: '',
  state: 'done',
  startedAt: 1,
  endedAt: 2,
  report: '',
  depth: 1,
  ...extra
})
const launcher = (id: string, extra: Partial<Launcher> = {}): Launcher => ({
  id,
  source: 'orca',
  title: '',
  provider: 'claude',
  agent: 'Claude',
  place: 'r1::/web',
  session: '',
  print: '',
  ...extra
})
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  print: '',
  paneKey: `panel-${id}`,
  title: `Chat ${id}`,
  provider: 'claude',
  agent: 'Claude',
  state: 'working',
  place: 'r1::/web',
  repo: 'web',
  terminal: false,
  updatedAt: 1,
  ...extra
})
const NONE = { agents: [], launchers: [] }
const build = (readings: Partial<Readings>) =>
  compose(
    { claude: NONE, orca: NONE, sessions: [], workers: new Set(), atlas: new Atlas(), ...readings },
    { loading: false, problems: [] }
  )

test('junta bajo el mismo chat sus corridas de Orca y sus subagentes de Claude', () => {
  const { agents, orchestrators } = build({
    sessions: [session('s', { print: 'huella' })],
    orca: {
      agents: [agent('a', 'run1'), agent('b', 'run2')],
      launchers: [launcher('run1', { session: 's' }), launcher('run2', { session: 's' })]
    },
    claude: {
      agents: [agent('c', 'conversacion', { source: 'claude' })],
      launchers: [launcher('conversacion', { source: 'claude', print: 'huella' })]
    }
  })
  assert.deepEqual(orchestrators.map((item) => [item.id, item.title, item.chat]), [['s', 'Chat s', 'working']])
  assert.deepEqual([...new Set(agents.map((item) => item.orchestratorId))], ['s'])
})

test('al cerrarse, el chat sigue siendo una sola conversación con su título', () => {
  const { orchestrators } = build({
    orca: { agents: [agent('a', 'run1')], launchers: [launcher('run1', { session: 's', print: 'huella', title: 'Viejo' })] },
    claude: {
      agents: [agent('c', 'conversacion')],
      launchers: [launcher('conversacion', { source: 'claude', print: 'huella', title: 'Mejoras del panel' })]
    }
  })
  assert.deepEqual(orchestrators.map((item) => [item.id, item.title, item.chat]), [['s', 'Mejoras del panel', null]])
})

test('una conversación que no es de ningún chat abierto queda aparte, sin adivinar', () => {
  const { orchestrators } = build({
    sessions: [session('s', { print: 'una' })],
    claude: { agents: [agent('c', 'otra')], launchers: [launcher('otra', { source: 'claude', print: 'dos', title: 'Otra' })] }
  })
  assert.deepEqual(orchestrators.map((item) => item.title), ['Chat s', 'Otra'])
})

test('un worker abierto no es un orquestador, salvo que lance los suyos', () => {
  const sessions = [session('jefe'), session('w1'), session('w2'), session('w3')]
  const workers = new Set(['w1', 'panel-w2', 'w3'])
  const orca = { agents: [agent('nieto', 'run')], launchers: [launcher('run', { session: 'w3' })] }
  assert.deepEqual(build({ sessions, workers, orca }).orchestrators.map((item) => item.id), ['jefe', 'w3'])
})

test('los que trabajan no cambian de lugar con cada mensaje; los inactivos van por recientes', () => {
  const order = (updatedAt: number) =>
    build({
      sessions: [
        session('viejo', { state: 'idle', updatedAt: 1 }),
        session('nuevo', { state: 'idle', updatedAt: 2 }),
        session('b', { updatedAt }),
        session('a', { updatedAt: 50 })
      ]
    }).orchestrators.map((item) => item.id)
  assert.deepEqual(order(1), ['a', 'b', 'nuevo', 'viejo'])
  assert.deepEqual(order(99), ['a', 'b', 'nuevo', 'viejo'])
})

test('sin título conocido dice de quién es el chat', () => {
  const orca = { agents: [agent('a', 'r1'), agent('b', 'r2')], launchers: [launcher('r1'), launcher('r2', { agent: '' })] }
  assert.deepEqual(build({ orca }).orchestrators.map((item) => item.title), ['Chat de Claude', 'Orquestador'])
})
