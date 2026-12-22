import { assert, test } from 'orca/testing'
import type { Json, RunOrca } from '../src/sources/orca-cli.ts'
import { toSession } from '../src/sources/orca-sessions.ts'
import { OrcaWorkers, stateOf } from '../src/sources/orca-workers.ts'

const worker = (id: string, workerState: string, extra: Json = {}): Json => ({
  dispatchId: id,
  taskId: `t-${id}`,
  runId: 'run1',
  workerState,
  dispatchStatus: workerState === 'succeeded' ? 'completed' : 'dispatched',
  projection: { liveness: { verdict: 'alive' }, workspace: { id: 'uuid::D:\\PROYECTOS\\web' } },
  ...extra
})

/** Un `orca orchestration` de mentira que anota lo que le piden. */
function fakeOrca(workers: () => Json[], detail: (id: string) => Json = () => ({})) {
  const calls: string[] = []
  const run: RunOrca = async (args) => {
    calls.push(args[0]!)
    switch (args[0]) {
      case 'worker-list':
        return { workers: workers() }
      case 'run-list':
        return { runs: [{ id: 'run1', objective: 'Rediseñar el panel' }] }
      case 'task-list':
        return {
          tasks: workers().map((w) => ({
            id: w.taskId,
            display_name: `Tarea ${w.dispatchId}`,
            spec: '## Goal\nQue ande',
            created_at: '2026-12-19 16:00:00',
            completed_at: w.workerState === 'succeeded' ? '2026-12-19T16:07:00Z' : null,
            result: w.workerState === 'succeeded' ? '{"subject":"Listo","body":"13 tests ok"}' : null
          }))
        }
      case 'dispatch-show':
        return { dispatch: { creator_orca_session_id: 'sess-1' } }
      default: {
        const id = args[2]!
        return {
          dispatch: { dispatchedAt: '2026-12-19 16:00:10', completedAt: null, depth: 1, ...detail(id).dispatch },
          worker: { startOptions: { launch: { effective: { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' } } } },
          observation: detail(id).observation
        }
      }
    }
  }
  return { run, calls }
}

test('arma un subagente corriendo con su orquestador', async () => {
  const { run } = fakeOrca(() => [worker('a', 'ready')])
  const { data, more } = await new OrcaWorkers(run).read()
  assert.equal(more, false)
  assert.deepEqual(data.launchers, [
    {
      id: 'run1',
      source: 'orca',
      title: 'Rediseñar el panel',
      provider: 'other',
      agent: '',
      place: 'uuid::D:\\PROYECTOS\\web',
      session: '',
      print: ''
    }
  ])
  assert.deepEqual(data.agents, [
    {
      id: 'a',
      source: 'orca',
      orchestratorId: 'run1',
      title: 'Tarea a',
      purpose: 'Que ande',
      agent: 'Antigravity',
      provider: 'antigravity',
      model: 'gemini-helium xhigh',
      state: 'running',
      startedAt: Date.UTC(2026, 11, 19, 16, 0, 10),
      endedAt: null,
      report: '',
      depth: 1
    }
  ])
})

test('detecta el proveedor y título del orquestador desde agent list o agent read y los cachea', async () => {
  const { run, calls } = fakeOrca(() => [
    worker('a', 'succeeded', { runId: 'run1' }),
    worker('b', 'succeeded', { runId: 'run2' })
  ])
  const runOrch: RunOrca = async (args) => {
    if (args[0] === 'run-list') {
      return {
        runs: [
          { id: 'run1', objective: 'Tarea a' },
          { id: 'run2', objective: 'Objetivo propio' }
        ]
      }
    }
    if (args[0] === 'dispatch-show') {
      calls.push('dispatch-show')
      return { dispatch: { creator_orca_session_id: args[2] === 't-a' ? 'sess-open' : 'sess-closed' } }
    }
    return run(args)
  }
  const agentCalls: string[] = []
  const runAgent: RunOrca = async (args) => {
    agentCalls.push(args[0]!)
    if (args[0] === 'list') {
      return { agents: [{ orcaSessionId: 'sess-open', agent: 'antigravity', title: 'Chat de Agy' }] }
    }
    return { agent: 'claude' }
  }

  const source = new OrcaWorkers(runOrch, {}, runAgent)
  const { data } = await source.read()
  assert.deepEqual(
    data.launchers.map((item) => [item.id, item.title, item.provider, item.agent, item.session]),
    [
      ['run1', 'Chat de Agy', 'antigravity', 'Antigravity', 'sess-open'],
      ['run2', 'Objetivo propio', 'claude', 'Claude', 'sess-closed']
    ]
  )
  assert.deepEqual(agentCalls, ['list', 'read'])

  calls.length = 0
  agentCalls.length = 0
  const restarted = new OrcaWorkers(runOrch, JSON.parse(JSON.stringify(source.cache)), runAgent)
  const again = await restarted.read()
  assert.deepEqual(again.data.launchers, data.launchers)
  assert.equal(calls.includes('dispatch-show'), false)
  assert.deepEqual(agentCalls, [])
})

test('no repite como orquestador el título copiado de una tarea', async () => {
  const { run } = fakeOrca(() => [worker('a', 'ready')])
  const copied: RunOrca = async (args) =>
    args[0] === 'run-list' ? { runs: [{ id: 'run1', objective: 'Tarea a' }] } : run(args)
  assert.equal((await new OrcaWorkers(copied).read()).data.launchers[0]!.title, '')
})

test('al terminar trae el resultado y después no lo vuelve a consultar', async () => {
  let state = 'ready'
  const { run, calls } = fakeOrca(() => [worker('a', state)])
  const source = new OrcaWorkers(run)
  await source.read()
  state = 'succeeded'
  const { data } = await source.read()
  assert.equal(data.agents[0]!.state, 'done')
  assert.equal(data.agents[0]!.endedAt, Date.UTC(2026, 11, 19, 16, 7))
  assert.equal(data.agents[0]!.report, 'Listo. 13 tests ok')

  calls.length = 0
  await source.read()
  assert.deepEqual(calls, ['worker-list'])

  // Un worker nuevo del plugin arranca con lo guardado.
  calls.length = 0
  const restarted = new OrcaWorkers(run, JSON.parse(JSON.stringify(source.cache)))
  assert.deepEqual((await restarted.read()).data.agents, data.agents)
  assert.equal(calls.includes('worker-show'), false)
})

test('trae los detalles de a tandas, primero lo que corre', async () => {
  const many = [...Array.from({ length: 9 }, (_, i) => worker(`h${i}`, 'succeeded')), worker('vivo', 'ready')]
  const { run, calls } = fakeOrca(() => many)
  const source = new OrcaWorkers(run)
  const first = await source.read()
  assert.equal(first.more, true)
  assert.equal(calls.filter((call) => call === 'worker-show').length, 6)
  assert.equal(first.data.agents.length, 10)
  assert.equal(first.data.agents.find((agent) => agent.id === 'vivo')!.agent, 'Antigravity')
  assert.equal((await source.read()).more, false)
})

test('avisa cuando el worker espera a la persona y explica las fallas', async () => {
  const waiting = fakeOrca(() => [worker('a', 'ready')], () => ({ observation: { agentWait: { source: 'hook' } } }))
  assert.equal((await new OrcaWorkers(waiting.run).read()).data.agents[0]!.state, 'waiting')
  const failed = fakeOrca(
    () => [worker('a', 'failed', { dispatchStatus: 'failed' })],
    () => ({ dispatch: { lastFailure: 'Sin cuota', completedAt: '2026-12-19T16:01:10Z' } })
  )
  const agent = (await new OrcaWorkers(failed.run).read()).data.agents[0]!
  assert.equal(agent.state, 'failed')
  assert.equal(agent.report, 'Sin cuota')
  assert.equal(agent.endedAt, Date.UTC(2026, 11, 19, 16, 1, 10))
})

test('un proceso muerto sin cierre queda sin señal, no corriendo', () => {
  assert.equal(stateOf(worker('a', 'ready', { projection: { liveness: { verdict: 'exited' } } })), 'unknown')
  assert.equal(stateOf(worker('a', 'stopped')), 'stopped')
  assert.equal(stateOf(worker('a', 'start_unknown')), 'unknown')
})

test('completa lo guardado por una versión que no anotaba la sesión', async () => {
  const { run } = fakeOrca(() => [worker('a', 'succeeded')])
  const old = { settled: {}, creators: { run1: { agent: 'claude', title: 'Mi chat' } } }
  const source = new OrcaWorkers(run, old, async (args) => (args[0] === 'list' ? { agents: [] } : { agent: 'claude' }))
  const [launcher] = (await source.read()).data.launchers
  assert.deepEqual([launcher!.session, launcher!.title], ['sess-1', 'Mi chat'])
})

test('recuerda el título del chat para cuando se cierre', async () => {
  const { run } = fakeOrca(() => [worker('a', 'succeeded')])
  const source = new OrcaWorkers(run, {}, async (args) => (args[0] === 'list' ? { agents: [] } : { agent: 'claude' }))
  await source.read()
  source.remember([toSession({ orcaSessionId: 'sess-1', agent: 'claude', title: 'Mejoras del panel', paneKey: 'x:y' })])
  source.remember([])
  assert.equal((await source.read()).data.launchers[0]!.title, 'Mejoras del panel')
})

test('dice en qué sesiones y paneles corren los workers', async () => {
  const { run } = fakeOrca(
    () => [worker('a', 'ready', { resource: { endpointIncarnation: 'structured:sess-w' } }), worker('b', 'succeeded')],
    (id) => ({ dispatch: { assigneePaneKey: `panel-${id}` } })
  )
  const source = new OrcaWorkers(run)
  assert.deepEqual([...(await source.read()).workers].sort(), ['panel-a', 'panel-b', 'sess-w'])
  const restarted = new OrcaWorkers(run, JSON.parse(JSON.stringify(source.cache)))
  assert.ok((await restarted.read()).workers.has('panel-b'))
})
