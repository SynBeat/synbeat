// Setup protocol fixture: no credentials, network, UAC or sandbox configuration.
const input = require('node:readline').createInterface({ input: process.stdin })
const mode = process.argv[2]
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
let initialized = false, checked = false, started = false
const result = (request, value) => send({ id: request.id, result: value })
const completed = success => send({ method: 'account/login/completed', params: { loginId: 'login-123', success, error: 'PRIVATE_TOKEN' } })
input.on('line', line => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') return result(request, { userAgent: 'test' })
  if (request.method === 'initialized') { initialized = true; return }
  if (!initialized) return process.exit(2)
  if (request.method === 'account/read') {
    if (request.params.refreshToken !== false) return process.exit(3)
    checked = true
    return result(request, { account: mode === 'saved' ? { type: 'chatgpt', email: 'PRIVATE_TOKEN' } : null, requiresOpenaiAuth: true })
  }
  if (request.method === 'account/login/start') {
    if (!checked || mode === 'saved' || request.params.type !== 'chatgpt') return process.exit(4)
    started = true
    if (mode === 'login-early') completed(true)
    result(request, { type: 'chatgpt', loginId: 'login-123', authUrl: mode === 'bad-url' ? 'https://evil.test/oauth/authorize?secret=PRIVATE_TOKEN' : 'https://auth.openai.com/oauth/authorize?state=fixture' })
    // A different attempt must not be allowed to complete the pending one.
    send({ method: 'account/login/completed', params: { loginId: 'another-login', success: true } })
    if (mode === 'login-success' || mode === 'login-failure') setTimeout(() => completed(mode === 'login-success'), 80)
    return
  }
  if (request.method === 'account/login/cancel') {
    if (!started || request.params.loginId !== 'login-123') return process.exit(5)
    completed(false)
    return result(request, {})
  }
  if (request.method === 'windowsSandbox/readiness') {
    if (request.params !== null) return process.exit(6)
    checked = true
    return result(request, { status: mode === 'sandbox-ready' ? 'ready' : mode === 'sandbox-invalid' ? 'other' : 'notConfigured' })
  }
  if (request.method === 'windowsSandbox/setupStart') {
    if (!checked || mode === 'sandbox-ready' || request.params.mode !== 'elevated' || Object.keys(request.params).length !== 1) return process.exit(7)
    result(request, { started: true })
    if (mode === 'sandbox-crash') return process.exit(8)
    if (mode !== 'sandbox-hang') setTimeout(() => send({ method: 'windowsSandbox/setupCompleted', params: { mode: 'elevated', success: mode !== 'sandbox-failure', error: 'PRIVATE_TOKEN' } }), 80)
    return
  }
  process.exit(9)
})
process.stderr.write('PRIVATE_TOKEN\n')
input.on('close', () => process.exit(0))
