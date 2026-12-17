// A deterministic protocol fixture. Never reads real credentials or sends model requests.
const readline = require('node:readline')
const mode = process.argv[2]
let initialized = false, notified = false
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const input = readline.createInterface({ input: process.stdin })
input.on('line', line => {
  const request = JSON.parse(line)
  if (mode === 'hang') return
  if (mode === 'exit') return process.exit(1)
  if (mode === 'garbage') return process.stdout.write('PRIVATE_TOKEN_not_json\n')
  if (mode === 'overflow') return process.stdout.write('x'.repeat(600 * 1024))
  if (request.method === 'initialize') {
    if (request.params.clientInfo.name !== 'synbeat_team_setup' || request.params.capabilities.experimentalApi !== false || 'jsonrpc' in request) return process.exit(2)
    initialized = true
    send({ method: 'notice', params: { secret: 'not returned' } })
    if (mode === 'request') send({ id: 'server-request', method: 'account/chatgptAuthTokens/refresh', params: {} })
    send({ id: 999, result: { account: { type: 'apiKey' } } })
    process.stdout.write('{"id":' + request.id + ',"res')
    setTimeout(() => process.stdout.write('ult":{"userAgent":"Codex/0.130.0"}}\n'), 5)
  } else if (request.method === 'initialized') { notified = initialized }
  else if (request.method === 'account/read') {
    if (!notified || request.params.refreshToken !== false) return process.exit(3)
    if (mode === 'error') return send({ id: request.id, error: { code: 1, message: 'PRIVATE_TOKEN' } })
    if (mode === 'malformed') return send({ id: request.id, result: { account: null } })
    const account = ['required', 'custom'].includes(mode) ? null : { type: mode === 'apiKey' ? 'apiKey' : 'chatgpt', email: 'private@example.test', planType: 'pro', accessToken: 'PRIVATE_TOKEN' }
    send({ id: request.id, result: { account, requiresOpenaiAuth: mode !== 'custom' } })
  } else if (request.method === 'windowsSandbox/readiness') {
    if (!notified || request.params !== null || mode === 'non-windows') return process.exit(6)
    if (mode === 'sandbox-hang') return
    if (mode === 'sandbox-exit') return process.exit(7)
    if (mode === 'sandbox-unsupported') return send({ id: request.id, error: { code: -32601, message: 'PRIVATE_TOKEN' } })
    if (mode === 'sandbox-error') return send({ id: request.id, error: { code: -32603, message: 'PRIVATE_TOKEN' } })
    const status = mode === 'sandbox-update' ? 'updateRequired' : mode === 'sandbox-not-configured' ? 'notConfigured'
      : mode === 'sandbox-malformed' ? 'PRIVATE_TOKEN' : 'ready'
    send({ id: request.id, result: { status, ignored: 'PRIVATE_TOKEN' } })
  } else if (request.id === 'server-request') {
    if (request.error?.code !== -32601 || request.result) process.exit(4)
  } else process.exit(5)
})
input.on('close', () => process.exit(0))
process.stderr.write('PRIVATE_TOKEN in diagnostics\n')
