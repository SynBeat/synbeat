// Protocol fixture only: it never executes the command displayed for approval.
const { createInterface } = require('node:readline')
const lines = createInterface({ input: process.stdin })
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const reply = (id, result) => send({ id, result })
const scope = { threadId: 'fixture-thread', turnId: 'fixture-turn' }
const mode = process.argv[3] || 'default'
const notify = (method, params) => send({ method, params: { ...scope, ...params } })
let cwd, active = false, awaitInterrupt = false, pauseAfterResult = false
lines.on('line', line => {
  const message = JSON.parse(line), params = message.params || {}
  if (!message.method) {
    if (message.id !== 'fixture-approval' || !active) return
    // The cancellation scenario keeps the tool pending until explicit interruption.
    if (awaitInterrupt) return
    setTimeout(() => {
      if (!active) return
      active = false
      const accepted = message.result?.decision === 'accept'
      notify('serverRequest/resolved', { requestId: 'fixture-approval' })
      notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: accepted ? 'completed' : 'declined', exitCode: accepted ? 0 : 1, aggregatedOutput: accepted ? 'fixture accepted' : 'fixture declined' } })
      if (pauseAfterResult) return
      notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text: accepted ? 'accepted once' : 'declined', phase: 'final_answer' } })
      notify('turn/completed', { turn: { id: scope.turnId, status: 'completed' } })
    }, 20)
  } else if (message.method === 'initialize') reply(message.id, { userAgent: 'synbeat-fixture' })
  else if (message.method === 'thread/read') reply(message.id, { thread: { id: scope.threadId, cwd: process.argv[2], status: { type:'idle' } } })
  else if (message.method === 'thread/start' || message.method === 'thread/resume') {
    if (mode === 'occupied' && message.method === 'thread/resume') {
      send({ id: message.id, error: { code: -32600, message: 'thread already has an active writer' } })
      return
    }
    cwd = params.cwd
    reply(message.id, { thread: { id: scope.threadId, status: { type: 'idle' } }, cwd, sandbox: params.sandbox ? mode === 'readOnly'
      ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } : undefined,
      approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, activePermissionProfile: params.permissions ? { id: params.permissions } : null })
  } else if (message.method === 'thread/compact/start') {
    reply(message.id, {})
    notify('turn/started', { turn: { id: scope.turnId, status: 'inProgress' } })
    notify('item/completed', { item: { id: 'compact', type: 'contextCompaction' } })
    notify('turn/completed', { turn: { id: scope.turnId, status: 'completed' } })
  } else if (message.method === 'turn/start') {
    if (mode === 'readOnly') {
      reply(message.id, { turn: { id: scope.turnId, status: params.sandboxPolicy?.type === 'readOnly' ? 'completed' : 'failed' } })
      return
    }
    if (mode === 'tool-error' || mode === 'tool-pending') {
      // A finished turn whose tool did not finish cleanly: failed, or still running past the turn.
      const pending = mode === 'tool-pending'
      reply(message.id, { turn: { id: scope.turnId, status: 'inProgress' } })
      notify('item/started', { item: { id: 'command', type: 'commandExecution', command: 'fixture-operation', cwd, status: 'inProgress' } })
      if (!pending) notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'failed', exitCode: 1, aggregatedOutput: 'fixture failure' } })
      notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text: 'finished anyway', phase: 'final_answer' } })
      notify('turn/completed', { turn: { id: scope.turnId, status: 'completed' } })
      return
    }
    active = true
    awaitInterrupt = params.input[0].text === 'Fixture cancellation'
    pauseAfterResult = params.input[0].text === 'Fixture interrupt after tool'
    reply(message.id, { turn: { id: scope.turnId, status: 'inProgress' } })
    notify('item/started', { item: { id: 'command', type: 'commandExecution', command: 'fixture-operation', cwd, status: 'inProgress' } })
    send({ id: 'fixture-approval', method: 'item/commandExecution/requestApproval', params: { ...scope, itemId: 'command', command: 'fixture-operation', cwd,
      // 'network': the command names a host it needs. 'expand': it needs a path outside the folder.
      ...(mode === 'network' ? { networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } } : mode === 'expand' ? { additionalPermissions: { fileSystem: { write: ['C:\\cache'] } } } : {}) } })
  } else if (message.method === 'turn/steer') {
    reply(message.id, { turnId: params.expectedTurnId })
  } else if (message.method === 'turn/interrupt') {
    active = false
    reply(message.id, {})
    notify('serverRequest/resolved', { requestId: 'fixture-approval' })
    notify('turn/completed', { turn: { id: scope.turnId, status: 'interrupted' } })
  }
})
