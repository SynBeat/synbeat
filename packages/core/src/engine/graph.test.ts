import { describe, expect, it } from 'vitest'
import {
  advanceGraph,
  startRun,
  validateGraph,
  createTask,
  deliveryReviewPlan,
  type HubDatabase,
  type PipelineGraph,
  type PipelineRunRow,
  type TaskRow,
  type NodeActivationRecord,
  type EdgeTraversalRecord,
} from './graph.js'

function controlledLoopGraph(): PipelineGraph {
  return {
    loop_policy: { max_rounds: 2 },
    stations: [
      { id: 'start', type: 'start', name: '开始' },
      { id: 'review', type: 'human_task', name: '审核', hint: '审核当前结果' },
      { id: 'decision', type: 'exclusive_gateway', name: '继续？' },
      { id: 'end', type: 'end', name: '结束' },
    ],
    edges: [
      { from: 'start', to: 'review' },
      { from: 'review', to: 'decision' },
      { from: 'decision', to: 'review', condition: 'rework' },
      { from: 'decision', to: 'end', default: true },
    ],
  }
}

function runFor(graph: PipelineGraph): PipelineRunRow {
  return {
    id: 'run-1',
    def_id: 'def-1',
    def_version: 1,
    name: 'loop test',
    creator: 'alice',
    status: 'running',
    snapshot_json: JSON.stringify(graph),
    run_version: 1,
    variables_json: '{}',
    archived_at: null,
    deleted_at: null,
    created_at: null,
    updated_at: null,
  }
}

function fakeDb(runtime?: { nodes: NodeActivationRecord[]; edges: EdgeTraversalRecord[]; commands?: Set<string> }): HubDatabase {
  const taskRows: TaskRow[] = []
  return {
    getTask: (id) => taskRows.find((task) => task.id === id) ?? null,
    updateTask: (id, updates) => {
      const task = taskRows.find((item) => item.id === id)
      if (task) Object.assign(task, updates)
    },
    insertTask: (task) => taskRows.push(task),
    queryTasks: (filters) => taskRows.filter((task) =>
      (!filters.runId || task.run_id === filters.runId) &&
      (!filters.stationId || task.station_id === filters.stationId) &&
      (!filters.status || task.status === filters.status) &&
      (filters.round === undefined || task.round === filters.round),
    ),
    distinctStationIds: (runId) => [...new Set(taskRows.filter((task) => task.run_id === runId).map((task) => task.station_id))],
    updateRun: () => {},
    insertRun: () => {},
    insertEvent: () => {},
    getBlobByRef: () => null,
    insertBlob: () => {},
    getUserByUsername: () => null,
    getMembership: () => null,
    getAgentEndpoint: () => null,
    recordNodeActivation: (row) => { runtime?.nodes.push(row) },
    recordEdgeTraversal: (row) => { runtime?.edges.push(row) },
    claimGraphCommand: ({ command_key }) => {
      if (!runtime?.commands) return true
      if (runtime.commands.has(command_key)) return false
      runtime.commands.add(command_key)
      return true
    },
    completeGraphCommand: () => {},
  }
}

describe('delivery review ownership', () => {
  it('places review at the first downstream human station through a gateway', () => {
    const graph: PipelineGraph = {
      stations: [
        { id: 'producer', type: 'human_task', name: '制作', actor_user: 'demo' },
        { id: 'route', type: 'exclusive_gateway', name: '路由' },
        { id: 'consumer', type: 'human_task', name: '使用', actor_user: 'test' },
      ],
      edges: [{ from: 'producer', to: 'route' }, { from: 'route', to: 'consumer', default: true }],
    }
    expect(deliveryReviewPlan(graph, 'producer', 'owner')).toEqual({ reviewers: ['test'], station_ids: ['consumer'], fallback: false })
  })

  it('falls back to the run creator for a terminal delivery', () => {
    const graph: PipelineGraph = {
      stations: [{ id: 'producer', type: 'human_task', name: '制作', actor_user: 'demo' }, { id: 'end', type: 'end', name: '结束' }],
      edges: [{ from: 'producer', to: 'end' }],
    }
    expect(deliveryReviewPlan(graph, 'producer', 'owner')).toEqual({ reviewers: ['owner'], station_ids: [], fallback: true })
  })
})

describe('controlled workflow loops', () => {
  it('requires an explicit bounded policy for cycles', () => {
    const graph = controlledLoopGraph()
    delete graph.loop_policy
    expect(() => validateGraph(graph)).toThrow('loop_policy.max_rounds')
  })

  it('accepts a gateway-controlled cycle with an exit', () => {
    expect(() => validateGraph(controlledLoopGraph())).not.toThrow()
  })

  it('requires an explicit approver for approval tasks', () => {
    const graph = controlledLoopGraph()
    graph.stations[1] = { id: 'review', type: 'approval_task', name: '审批', hint: '审批结果' }
    expect(() => validateGraph(graph)).toThrow('必须指定审批人')
    graph.stations[1].actor_user = 'alice'
    expect(() => validateGraph(graph)).not.toThrow()
    graph.stations[1].approval_policy = { mode: 'all', approvers: ['alice', 'bob'] }
    expect(() => validateGraph(graph)).not.toThrow()
    graph.stations[1].approval_policy = { mode: 'all', approvers: ['bob'] }
    expect(() => validateGraph(graph)).toThrow('actor_user 必须包含')
  })

  it('allows a durable wait task but rejects Agent execution', () => {
    const graph = controlledLoopGraph()
    graph.stations[1] = { id: 'review', type: 'wait_task', name: '等待外部输入', hint: '等待外部系统确认' }
    expect(() => validateGraph(graph)).not.toThrow()
    graph.stations[1].actor_agent = 'agent-1'
    expect(() => validateGraph(graph)).toThrow('等待节点')
  })

  it('materializes a timer wait deadline on the task instance', () => {
    const graph = controlledLoopGraph()
    graph.stations[1] = { id: 'review', type: 'wait_task', name: '定时等待', hint: '等待计时器', wait_policy: { mode: 'timer', delay_seconds: 60 } }
    expect(() => validateGraph(graph)).not.toThrow()
    const task = createTask(fakeDb(), runFor(graph), graph.stations[1], 1)
    expect(task.wait_until).toMatch(/^20/)
  })

  it('rejects a cycle without an exclusive gateway', () => {
    const graph = controlledLoopGraph()
    graph.stations = graph.stations.filter((station) => station.id !== 'decision')
    graph.edges = [
      { from: 'start', to: 'review' },
      { from: 'review', to: 'review-2' },
      { from: 'review-2', to: 'review' },
      { from: 'review-2', to: 'end' },
    ]
    graph.stations.push({ id: 'review-2', type: 'human_task', name: '复核', hint: '复核' })
    expect(() => validateGraph(graph)).toThrow('必须包含排他网关')
  })

  it('finishes the repeated path instead of creating a task beyond the round cap', () => {
    const graph = controlledLoopGraph()
    const db = fakeDb()
    const run = runFor(graph)
    const first = startRun(db, run)
    expect(first).toHaveLength(1)
    first[0].status = 'acknowledged'

    const second = advanceGraph(db, run, first[0], 'rework')
    expect(second).toHaveLength(1)
    expect(second[0].round).toBe(2)
    second[0].status = 'acknowledged'

    const beyondLimit = advanceGraph(db, run, second[0], 'rework')
    expect(beyondLimit).toHaveLength(0)
    expect(run.status).toBe('running')
    expect(run.loop_limit_reached).toBe(true)
    expect(run.loop_limit_station_id).toBe('review')
    expect(run.loop_limit_round).toBe(2)
  })

  it('records the concrete node and edge path for runtime projection', () => {
    const graph = controlledLoopGraph()
    const runtime: { nodes: NodeActivationRecord[]; edges: EdgeTraversalRecord[] } = { nodes: [], edges: [] }
    const db = fakeDb(runtime)
    const run = runFor(graph)

    const [review] = startRun(db, run)
    expect(runtime.nodes.map((item) => [item.station_id, item.state])).toEqual([
      ['start', 'completed'],
      ['review', 'active'],
    ])
    expect(runtime.edges.map((item) => [item.from_station_id, item.to_station_id])).toEqual([
      ['start', 'review'],
    ])

    review.status = 'acknowledged'
    advanceGraph(db, run, review, '')
    expect(runtime.nodes.some((item) => item.station_id === 'decision' && item.state === 'completed')).toBe(true)
    expect(runtime.nodes.some((item) => item.station_id === 'end' && item.state === 'completed')).toBe(true)
    expect(runtime.edges.some((item) => item.from_station_id === 'decision' && item.to_station_id === 'end' && item.is_default)).toBe(true)
  })

  it('does not apply the same graph command twice', () => {
    const graph = controlledLoopGraph()
    const runtime: { nodes: NodeActivationRecord[]; edges: EdgeTraversalRecord[]; commands: Set<string> } = { nodes: [], edges: [], commands: new Set() }
    const db = fakeDb(runtime)
    const run = runFor(graph)
    const [review] = startRun(db, run)

    expect(startRun(db, run)).toEqual([])
    expect(db.queryTasks({ runId: run.id, stationId: 'review' })).toHaveLength(1)

    review.status = 'acknowledged'
    advanceGraph(db, run, review, '')
    const edgeCount = runtime.edges.length
    expect(advanceGraph(db, run, review, '')).toEqual([])
    expect(runtime.edges).toHaveLength(edgeCount)
  })

  it('routes an exclusive gateway with typed run-variable conditions', () => {
    const graph = controlledLoopGraph()
    graph.edges = graph.edges.map((edge) => edge.from === 'decision' && edge.to === 'review'
      ? { ...edge, condition: 'amount >= 10000 && approved == true' }
      : edge)
    const db = fakeDb()
    const run = runFor(graph)
    run.variables_json = JSON.stringify({ amount: 12000, approved: true })
    const [review] = startRun(db, run)
    review.status = 'acknowledged'

    const [secondRound] = advanceGraph(db, run, review, '')
    expect(secondRound.station_id).toBe('review')
    expect(secondRound.round).toBe(2)
  })

  it('routes only the matching terminal outcome edge', () => {
    const graph: PipelineGraph = {
      stations: [
        { id: 'start', type: 'start', name: '开始' },
        { id: 'work', type: 'agent_task', name: '执行', hint: '执行任务', actor_agent: 'agent-a', execution_policy: { timeout_seconds: 60, retry: { max_attempts: 3, strategy: 'exponential', delay_seconds: 5 } } },
        { id: 'recover', type: 'human_task', name: '异常处理', hint: '处理执行异常' },
        { id: 'end', type: 'end', name: '结束' },
      ],
      edges: [
        { from: 'start', to: 'work' },
        { from: 'work', to: 'end' },
        { from: 'work', to: 'recover', outcome: 'failure' },
        { from: 'recover', to: 'end' },
      ],
    }
    expect(() => validateGraph(graph)).not.toThrow()
    const db = fakeDb()
    const run = runFor(graph)
    const [work] = startRun(db, run)
    work.status = 'failed'
    const [recovery] = advanceGraph(db, run, work, '', 'failure')
    expect(recovery.station_id).toBe('recover')
    expect(db.queryTasks({ runId: run.id, stationId: 'end' })).toHaveLength(0)
  })
})
