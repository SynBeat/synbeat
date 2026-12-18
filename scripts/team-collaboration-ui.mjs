// Browser acceptance against the built Team UI, with an isolated mock Hub.
// No real account, external model, invitation or work is created.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { resolve, join, extname, sep } from 'node:path'
import { tmpdir } from 'node:os'

const root = resolve('packages/team/dist'), output = resolve('test-results/team-collaboration')
await mkdir(output, { recursive: true })
const code = 'abcdefghijklmnopABCDEFGHIJKLMNOP', now = new Date().toISOString()
const room = { id: 'room', name: '发布协作群', workspace_id: 'ws', space_mode: 'dedicated', conversation_kind: 'collaboration', work_items: [], active_work_item: null, status: 'active', my_role: 'owner', created_by: 'alice', created_at: now, updated_at: now }
const agent = { id: 'helper', name: '资料助手', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]', createdBy: 'alice' }
const graph = { stations: [
  { id: 'start', type: 'start', name: '开始' },
  { id: 'report', type: 'agent_task', name: '整理报告', actor_agent: agent.id, actor_user: 'alice', hint: '整理发布报告，附上资料来源。' },
  { id: 'review', type: 'approval_task', name: '人工验收', actor_user: 'alice', hint: '检查最终报告和引用。' },
  { id: 'end', type: 'end', name: '结束' },
], edges: [['start','report'],['report','review'],['review','end']].map(([from,to]) => ({from,to})) }
const invitation = { id: 'invitation', room_id: 'room', organization_id: 'org', join_organization: true, status: 'pending', expires_at: new Date(Date.now()+86400000).toISOString() }
const requests = [], errors = [], checks = []
let workCreated = false, invited = false, revoked = false, drafts = 0
function responseFor(path, method, body) {
  if (path === '/api/hub/rooms/room/memory') return { workspace_id: room.workspace_id, version: 'fixture', content: '' }
  if (path.endsWith('/files/read')) return { workspace_id: 'ws', path: 'MEMORY.md', content: '', size: 0 }
  if (path === '/api/hub/conversation-workspaces/rooms/room') return { current_id: 'ws', can_manage: true, items: [{ id: 'ws', name: '群空间', storage: 'hub' }] }
  if (path === '/api/hub/auth/me') return { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'admin', membership_role: 'owner' }
  if (path === '/api/hub/organizations') return { items: [{ id: 'org', name: '产品组', role: 'owner' }] }
  if (path === '/api/hub/rooms') return { items: [room] }
  if (path === '/api/agents') return { items: [agent] }
  if (path === '/api/hub/rooms/room/members') return { items: [{ subject_type: 'agent', subject_id: agent.id, agent }, { subject_type: 'user', subject_id: 'alice', user: { user_id: 'alice', username: 'alice' }, role: 'owner' }] }
  if (path.endsWith('/members')) return { items: [{ user_id: 'alice', username: 'alice', role: 'owner', status: 'active' }] }
  if (path === '/api/hub/rooms/room/invitations') {
    if (method === 'POST') { invited = true; return { ...invitation, join_organization: body.join_organization, code } }
    return { can_invite_organization: true, items: invited && !revoked ? [invitation] : [] }
  }
  if (path === '/api/hub/rooms/room/invitations/invitation') { revoked = true; return { ok: true } }
  if (path === '/api/hub/rooms/invitations/preview') { assert.equal(body.code, code); return { ...invitation, invited_by: 'bob', room_name: room.name, organization_name: '产品组', needs_organization_membership: true, access_description: '加入后可查看本群历史消息、共享文件和工作成果。' } }
  if (path === '/api/hub/rooms/invitations/accept') { assert.equal(body.code, code); return { room_id: 'room', workspace_id: 'ws', organization_id: 'org' } }
  if (path === '/api/hub/rooms/room/workflows/draft') { drafts++; assert(body.instruction.includes('发布报告')); return drafts === 1 ? { status: 422, detail: '模型未返回有效流程，请调整描述后重试。' } : { graph } }
  if (path === '/api/hub/rooms/room/workflows') { assert.equal(body.graph.stations.length, 4); assert(body.request_id.length >= 16); workCreated = true; return { work_item_id: 'work', run_id: 'run' } }
  if (path.includes('/messages')) return { items: [] }
  if (path.endsWith('/work-activity')) return { items: [], revision: 'fixture' }
  return { items: [], entries: [], files: [], ok: true }
}
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname
    if (path.startsWith('/api/')) {
      let raw = ''; for await (const chunk of req) raw += chunk
      const body = raw ? JSON.parse(raw) : {}
      requests.push({ path, method: req.method, body })
      const value = responseFor(path, req.method, body)
      res.writeHead(typeof value.status === 'number' ? value.status : 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); return
    }
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : decodeURIComponent(path)))
    if (!file.startsWith(root + sep)) { res.writeHead(403); res.end(); return }
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }); res.end(await readFile(file))
  } catch (error) { errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end() }
})
server.on('upgrade', (_, socket) => socket.destroy())
await new Promise(done => server.listen(0, '127.0.0.1', done))
const origin = `http://127.0.0.1:${server.address().port}`
const chrome = process.env.SYNBEAT_CHROMIUM_EXECUTABLE || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
assert(chrome, 'Chrome/Edge required')
const profile = await mkdtemp(join(tmpdir(), 'synbeat-collaboration-'))
const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore', windowsHide: true })
let ws, nextId = 1
const pending = new Map(), pause = ms => new Promise(done => setTimeout(done, ms))
async function eventually(fn, label, timeout = 15000) { const end = Date.now()+timeout; while (Date.now()<end) { if (await fn()) return; await pause(80) } throw Error('Timeout: '+label) }
function send(method, params = {}) { const id = nextId++; return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: '+method)) }, 15000); pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject }); ws.send(JSON.stringify({ id, method, params })) }) }
async function evaluate(expression) { const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value }
async function button(label) { const expression = `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}&&!b.disabled)`; await eventually(() => evaluate(`Boolean(${expression})`), label); await evaluate(`(${expression}).click()`) }
async function fill(selector, value) { await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`) }
async function closeDialog() { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }) }
async function shot(name) { const result = await send('Page.captureScreenshot', { format: 'png' }); await writeFile(join(output, name+'.png'), Buffer.from(result.data, 'base64')) }
try {
  let port
  await eventually(async () => { try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); return port > 0 } catch { return false } }, 'browser port', 60000)
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl)
  await new Promise((done, reject) => { ws.addEventListener('open', done, { once: true }); ws.addEventListener('error', reject, { once: true }) })
  ws.addEventListener('message', event => { const value = JSON.parse(String(event.data)); if (value.id) { const item = pending.get(value.id); pending.delete(value.id); if (item) value.error ? item.reject(Error(value.error.message)) : item.resolve(value.result) } if (value.method === 'Runtime.exceptionThrown') errors.push(value.params.exceptionDetails.exception?.description || value.params.exceptionDetails.text) })
  await send('Runtime.enable'); await send('Page.enable')
  await send('Page.navigate', { url: origin + '/?language-check' })
  await eventually(() => evaluate("Boolean(document.querySelector('[data-testid=language-picker]'))"), 'language picker')
  const viewport = async width => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 760 })
    await pause(200)
  }
  await viewport(320)
  await fill('#login-username', 'alice')
  for (const [language, heading] of [['en', 'Welcome back'], ['zh-CN', '欢迎回来']]) {
    await evaluate(`(() => { const select = document.querySelector('[data-testid=language-picker]'); select.value = '${language}'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await eventually(() => evaluate(`document.documentElement.lang === '${language}' && document.querySelector('h1')?.textContent === '${heading}'`), heading)
    for (const width of [320, 768, 1440]) {
      await viewport(width)
      assert(await evaluate("document.querySelector('.login-brand').getBoundingClientRect().right < document.querySelector('.login-language').getBoundingClientRect().left"))
      assert.deepEqual(await evaluate("(() => {const el=document.querySelector('.login-language');return [el.offsetWidth,el.offsetHeight,el.querySelector('svg').getBoundingClientRect().width,getComputedStyle(el.querySelector('select')).opacity]})()"), [44,44,18,'0'])
      await shot('login-'+language+'-'+width)
    }
    assert.equal(await evaluate("document.querySelector('#login-username').value"), 'alice')
  }
  await send('Page.reload')
  await eventually(() => evaluate("document.querySelector('[data-testid=language-picker]')?.value === 'zh-CN' && document.querySelector('#login-username')?.value === ''"), 'saved language')
  checks.push('language switching and persistence')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('hub_access_token','fixture');localStorage.setItem('team_theme','light')" })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: `${origin}/#join_room=${code}` })
  await button('查看群邀请'); await button('确认加入组织和群聊')
  await eventually(() => evaluate("!location.hash.includes('join_room')&&!document.querySelector('[role=dialog]')"), 'joined')
  assert.equal(requests.filter(r=>r.path.endsWith('/invitations/accept')).length, 1)
  checks.push('Link opens preview; explicit organization and room consent; joined room selected')
  // Simulate changing the language in another tab while composing a message.
  const setChatLanguage = async language => {
    await evaluate(`(() => {
      localStorage.setItem('synbeat-language', '${language}')
      window.dispatchEvent(new StorageEvent('storage', {key: 'synbeat-language'}))
    })()`)
  }
  const composer = 'textarea[placeholder*="@"]'
  await eventually(() => evaluate(`Boolean(document.querySelector('${composer}'))`), 'room composer')
  await fill(composer, '保留原文 · Draft {name}')
  await setChatLanguage('en')
  await eventually(() => evaluate("Boolean(document.querySelector('button[aria-label=Send]'))"), 'English send button')
  assert.equal(await evaluate(`document.querySelector('${composer}').placeholder`), 'Type a message or @mention a person or agent')
  assert.equal(await evaluate(`document.querySelector('${composer}').value`), '保留原文 · Draft {name}')
  assert(await evaluate("document.body.innerText.includes('发布协作群')"))
  assert(await evaluate("Boolean(document.querySelector('input[placeholder=\"Search people, agents or messages\"]'))"))
  await button('Group invitation link')
  await eventually(() => evaluate("document.querySelector('[role=dialog]')?.innerText.includes('Invite colleagues to the group')"), 'English group invitation')
  await closeDialog()
  await evaluate("document.querySelector('button[aria-label=Workbench]').click()")
  await eventually(() => evaluate("document.querySelector('#conversation-workbench')?.innerText.includes('Scheduled')"), 'English workbench tabs')
  await viewport(320)
  const closePhoneDetails = async () => {
    await evaluate("document.querySelector('.mobile-details-dialog [data-close-details]')?.click()")
    await eventually(() => evaluate("!document.querySelector('.mobile-details-dialog')"), 'phone details closed')
  }
  await closePhoneDetails()
  for (const width of [320, 360, 390]) {
    await viewport(width)
    await shot('workbench-'+width)
    assert(await evaluate("Math.abs(document.querySelector('.composer-tools').getBoundingClientRect().top - document.querySelector('[data-composer-action]').getBoundingClientRect().top)<2"), 'composer actions at '+width)
    assert(await evaluate("(()=>{const nav=document.querySelector('.workbench-tabs');return nav && nav.clientWidth>0 && nav.scrollWidth<=nav.clientWidth && new Set([...nav.children].map(b=>b.offsetTop)).size===1})()"), 'workbench tabs at '+width)
  }
  await viewport(1440)
  await evaluate("document.querySelector('[aria-label=\"Close workbench\"]').click()")
  await evaluate(`document.querySelector('.conversation-toolbar button[aria-label="Files and details"][aria-expanded="false"]')?.click()`)
  await eventually(() => evaluate("document.body.innerText.includes('Ask as needed') && document.body.innerText.includes('Space memory')"), 'English permissions and space memory')
  checks.push('English group invitation, workbench, permissions and space memory')
  await setChatLanguage('zh-CN')
  await eventually(() => evaluate("Boolean(document.querySelector('button[aria-label=发送]'))"), 'Chinese send button')
  assert.equal(await evaluate(`document.querySelector('${composer}').value`), '保留原文 · Draft {name}')
  await fill(composer, '')
  checks.push('Conversation language switch preserves draft and room name')
  await button('群邀请链接'); await button('生成一次性邀请')
  await eventually(() => evaluate("Boolean(document.querySelector('input[aria-label=群邀请码]')?.value)"), 'invitation generated')
  assert.equal(await evaluate("document.querySelector('input[aria-label=群邀请码]').value"), code)
  assert.equal(await evaluate("document.querySelector('input[aria-label=群邀请链接]').value"), `${origin}/#join_room=${code}`)
  await shot('invitation-desktop')
  await closeDialog()
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await pause(250)
  await button('群邀请链接'); await button('生成一次性邀请')
  await eventually(() => evaluate("Boolean(document.querySelector('input[aria-label=群邀请码]')?.value)"), 'phone invitation')
  assert(await evaluate("(()=>{const d=document.querySelector('[role=dialog]');return d.scrollWidth<=d.clientWidth&&d.getBoundingClientRect().right<=innerWidth})()"))
  await shot('invitation-phone'); await button('撤销'); await eventually(()=>revoked, 'revoked')
  await closeDialog(); await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
  checks.push('One-use invitation code/link and revocation; phone dialog fits')
  await eventually(()=>evaluate("Boolean(document.querySelector('button[aria-label=关联工作]'))"), 'work action')
  await evaluate("document.querySelector('button[aria-label=关联工作]').click()")
  await button('创建新工作'); await fill('#new-work-title', '发布报告')
  await setChatLanguage('en')
  await eventually(() => evaluate("document.querySelector('label[for=new-work-title]')?.textContent === 'Work title' && document.querySelector('#new-work-title')?.value === '发布报告'"), 'English work dialog preserves title')
  await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.includes('Workflow')).click()")
  await eventually(() => evaluate("document.body.innerText.includes('Draft workflow with AI') && document.body.innerText.includes('Confirm and start workflow')"), 'English workflow actions')
  await setChatLanguage('zh-CN')
  await eventually(() => evaluate("document.body.innerText.includes('AI 生成流程草稿') && document.querySelector('#new-work-title')?.value === '发布报告'"), 'Chinese workflow draft preserved')
  checks.push('Work title and workflow selection survive both language switches')
  await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.includes('流程工作')).click()")
  await button('AI 生成流程草稿')
  await eventually(()=>evaluate("document.querySelector('[role=alert]')?.textContent.includes('模型未返回有效流程')"), 'draft error')
  assert.equal(workCreated, false)
  await button('AI 生成流程草稿')
  await eventually(()=>evaluate("document.querySelectorAll('.react-flow__node').length===4"), 'editable graph')
  assert.equal(workCreated, false)
  await shot('workflow-draft'); await button('保存流程')
  await button('确认并启动流程'); await eventually(()=>workCreated, 'confirmed start')
  assert.equal(requests.filter(r=>r.path.endsWith('/workflows')).length, 1)
  checks.push('Draft failure is visible; retry opens editable DAG without dispatch; confirmation starts exactly once')
  await setChatLanguage('en')
  await eventually(() => evaluate("Boolean(document.querySelector('button[aria-label=Contacts]'))"), 'English contacts tab')
  await evaluate("document.querySelector('button[aria-label=Contacts]').click()")
  await eventually(() => evaluate("Boolean(document.querySelector('input[placeholder=\"Search colleagues, agents or teams\"]'))"), 'English directory search')
  await eventually(() => evaluate("document.body.innerText.includes('资料助手')"), 'original agent name')
  await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('资料助手')).click()")
  await eventually(() => evaluate("document.body.innerText.includes('System prompt')"), 'English agent profile')
  await setChatLanguage('zh-CN')
  await eventually(() => evaluate("document.body.innerText.includes('系统提示词') && document.body.innerText.includes('资料助手')"), 'Chinese agent profile')
  checks.push('Contacts and agent profile switch without translating agent names')
  await viewport(320)
  for (const language of ['en','zh-CN']) {
    await setChatLanguage(language)
    await pause(200)
    for (const [index, name] of ['messages','contacts','more','account'].entries()) {
      await evaluate("document.querySelectorAll('.app-rail button')["+index+"].click()")
      await pause(180)
      if (name==='messages') await closePhoneDetails()
      const pane = ['.conversation-list','.people-center','.app-rail','.settings-center'][index]
      await eventually(() => evaluate("Boolean(document.querySelector('"+pane+"')?.offsetWidth)"), 'visible '+name)
      await shot(name+'-'+language)
      assert(await evaluate("!document.querySelector('.mobile-details-dialog')"))
      assert(await evaluate("(()=>{const items=[...document.querySelectorAll('.app-rail button')];return items.length===4 && items.every(b=>b.offsetWidth>=44 && b.getBoundingClientRect().right<=innerWidth) && items[3].hasAttribute('data-rail-account')})()"), 'phone navigation '+language+' '+name)
      if (name==='more') {
        await evaluate("document.querySelector('[data-testid=mobile-more] nav button:last-child').click()")
        await pause(180)
        await shot('market-'+language)
      }
    }
  }
  checks.push('Narrow login, navigation and workbench layouts')
  assert.deepEqual(errors, [])
  await writeFile(join(output, 'result.json'), JSON.stringify({ checks, requests, errors }, null, 2))
  console.log(JSON.stringify({ passed: checks, output }, null, 2))
} catch (error) {
  await writeFile(join(output, 'failure.json'), JSON.stringify({ error: String(error.stack), checks, requests, errors, body: ws?.readyState===1 ? await evaluate('document.body.innerText').catch(()=> '') : '' }, null, 2))
  if (ws?.readyState===1) await shot('failure').catch(()=>{})
  throw error
} finally {
  if (ws?.readyState===1) await send('Browser.close').catch(()=>{})
  ws?.close(); child.kill(); server.closeAllConnections(); server.close()
  // This profile was created here; never touch a real browser profile.
  if (profile.startsWith(join(tmpdir(), 'synbeat-collaboration-'))) await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 }).catch(()=>{})
}
