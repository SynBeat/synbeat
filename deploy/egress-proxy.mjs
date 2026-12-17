import { BlockList, connect as netConnect, isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { networkInterfaces } from 'node:os'
import http from 'node:http'
import https from 'node:https'

const denied = new BlockList()
for (const [ip, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) denied.addSubnet(ip,prefix,'ipv4')
const global6 = new BlockList(); global6.addSubnet('2000::',3,'ipv6')
for (const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]) denied.addSubnet(ip,prefix,'ipv6')
export function publicAddress(address) {
  const family = isIP(address)
  return family === 4 ? !denied.check(address,'ipv4') : family === 6 && global6.check(address,'ipv6') && !denied.check(address,'ipv6')
}
const hostName = value => value.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase()
const addressKey = address => isIP(address) === 6 ? hostName(new URL(`http://[${address}]/`).hostname) : address
export function networkTarget(kind, value, method = 'GET') {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f\\]/.test(value)) throw new Error('Invalid target')
  const url = new URL(kind === 'connect' ? `https://${value}` : value)
  if (!['http:','https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) throw new Error('Invalid target')
  if (kind === 'connect' && (url.pathname !== '/' || url.search)) throw new Error('Invalid tunnel target')
  if (kind !== 'connect' && (!/^[A-Z]{1,20}$/.test(method) || ['CONNECT','TRACE'].includes(method))) throw new Error('Invalid HTTP method')
  const host = hostName(url.hostname), port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!port || port > 65535 || !isIP(host) && (!host.includes('.') || /\.(?:localhost|local|internal)$/.test(host))) throw new Error('Private target')
  return { url, host, port, operation: { kind, method: kind === 'connect' ? 'CONNECT' : method,
    target: kind === 'connect' ? `${url.hostname}:${port}` : url.href } }
}
async function boundedLookup(host, lookup) {
  if (isIP(host)) return [{ address: host, family: isIP(host) }]
  let timer
  try { return await Promise.race([lookup(host,{all:true,verbatim:true}),new Promise((_,reject) => {
    timer=setTimeout(()=>reject(new Error('DNS timeout')),5000); timer.unref?.()
  })]) } finally { clearTimeout(timer) }
}
export async function publicDestination(target, protectedHosts = [], lookup = dnsLookup, localAddresses = []) {
  const protectedNames = protectedHosts.map(hostName)
  if (protectedNames.some(host => target.host === host || target.host.endsWith(`.${host}`))) throw new Error('Protected destination')
  const protectedAddresses = new Set(localAddresses.filter(address=>!address.includes('%')).map(addressKey))
  for (const name of protectedNames) {
    if (!isIP(name) && (!name.includes('.') || /\.(?:localhost|local|internal)$/.test(name))) continue
    for (const answer of await boundedLookup(name,lookup)) protectedAddresses.add(addressKey(answer.address))
  }
  const answers = await boundedLookup(target.host,lookup)
  if (!answers.length || answers.some(answer => !publicAddress(answer.address) || protectedAddresses.has(addressKey(answer.address)))) throw new Error('Non-public destination')
  return answers[0]
}
const hopHeaders = ['connection','proxy-connection','proxy-authorization','proxy-authenticate','keep-alive','transfer-encoding','te','trailer','upgrade']
function cleanHeaders(headers) {
  const names = new Set([...hopHeaders,...String(headers.connection || '').toLowerCase().split(',').map(s=>s.trim())])
  return Object.fromEntries(Object.entries(headers).filter(([name])=>!names.has(name.toLowerCase())))
}

/** The Hub authorizes; this gateway alone resolves/pins and opens public sockets. */
export function createEgressHandlers({ control, lookup = dnsLookup, protectedHosts = [],
  connect = netConnect, request = (url,options,callback) => (url.protocol === 'https:' ? https : http).request(options,callback),
  intervalMs = 1000, maximum = 128, connectionMs = 300_000, onError = () => {} } = {}) {
  const leases = new Map(), connections = new Set()
  const localAddresses = Object.values(networkInterfaces()).flat().filter(Boolean).map(value=>value.address)
  let closed = false
  async function begin(req, target, stop, signal) {
    if (closed || connections.size >= maximum) throw new Error('Gateway capacity unavailable')
    const token = String(req.headers['proxy-authorization'] || '').replace(/^Bearer /,'')
    if (!token || token.length > 64*1024) throw new Error('Proxy capability required')
    connections.add(stop)
    const info = await control('check',token,undefined,signal)
    const names = [...new Set([...protectedHosts,...(info.protectedHosts || [])])]
    if(isIP(target.host) && !publicAddress(target.host))throw new Error('Non-public destination')
    if(names.map(hostName).some(host=>target.host===host || target.host.endsWith(`.${host}`)))throw new Error('Protected destination')
    // DNS queries can themselves carry data. Do not resolve an agent-chosen
    // hostname until the owner has authorized the network operation.
    const approved = await control('authorize',token,target.operation,signal)
    if (signal.aborted || approved.runId !== info.runId || Date.parse(approved.expiresAt) <= Date.now()) throw new Error('Network approval expired')
    // A human can take minutes. Resolve only after approval; connect only to
    // this checked address, never let the HTTP client resolve the name again.
    const address = await publicDestination(target,names,lookup,localAddresses)
    const current = await control('check',token,undefined,signal)
    if(signal.aborted || current.runId !== info.runId || Date.parse(current.expiresAt)<=Date.now())throw new Error('Network authority revoked')
    // A signed capability has multiple equivalent JSON/base64 encodings.
    // Quotas belong to the Hub-verified Run, never to the supplied token text.
    const key = info.runId
    let lease = leases.get(key)
    if (lease && lease.stops.size >= 8) throw new Error('Run network capacity unavailable')
    if (!lease) {
      lease = { stops: new Set(), checking: false }
      leases.set(key,lease)
      const revoke = () => { for (const close of [...lease.stops]) close() }
      lease.timer = setInterval(async () => {
        if (lease.checking) return
        lease.checking=true
        try { const current=await control('check',token); if(current.runId!==info.runId || Date.parse(current.expiresAt)<=Date.now())revoke() }
        catch { revoke() } finally { lease.checking=false }
      },intervalMs)
      lease.timer.unref?.()
      lease.expiry = setTimeout(revoke,Math.max(1,Math.min(2_147_483_647,Date.parse(approved.expiresAt)-Date.now())))
      lease.expiry.unref?.()
    }
    lease.stops.add(stop)
    return { address, release: () => {
      lease.stops.delete(stop)
      if (!lease.stops.size) { clearInterval(lease.timer);clearTimeout(lease.expiry);leases.delete(key) }
    } }
  }
  async function handleRequest(req,res) {
    let outgoing, release, timer
    const abort = new AbortController()
    const stop = () => { abort.abort(); outgoing?.destroy(); release?.(); connections.delete(stop);clearTimeout(timer); if(!res.writableEnded)res.destroy() }
    res.once('close',stop);res.once('error',stop);req.once('aborted',stop);req.once('error',stop)
    try {
      const target = networkTarget('http',req.url,req.method)
      const allowed = await begin(req,target,stop,abort.signal); release=allowed.release
      if(abort.signal.aborted)throw new Error('Cancelled')
      timer=setTimeout(stop,connectionMs);timer.unref?.()
      const headers=cleanHeaders(req.headers);headers.host=target.url.host;headers.connection='close'
      outgoing=request(target.url,{ hostname:allowed.address.address,family:allowed.address.family,port:target.port,
        servername:isIP(target.host)?undefined:target.host,method:req.method,path:target.url.pathname+target.url.search,
        headers,agent:false,signal:abort.signal },incoming=>{
          const outgoingHeaders=cleanHeaders(incoming.headers);outgoingHeaders.connection='close'
          res.writeHead(incoming.statusCode || 502,outgoingHeaders)
          incoming.once('error',stop);incoming.pipe(res)
        })
      outgoing.once('error',()=>{ if(!res.headersSent)res.writeHead(502).end();else stop() })
      // No redirects are followed by the gateway. Every new destination is
      // checked again when the client requests it through the proxy.
      let size=0
      req.on('data',chunk=>{size+=chunk.length;if(size>8*1024*1024){outgoing.destroy();if(!res.headersSent)res.writeHead(413).end();else stop()}})
      req.pipe(outgoing)
    } catch(error) { onError(error);if(!res.headersSent)res.writeHead(403).end();else stop() }
    finally { if(res.writableEnded)stop() }
  }
  async function handleConnect(req,socket,head) {
    let remote,release,timer
    const abort=new AbortController()
    const stop=()=>{abort.abort();remote?.destroy();socket.destroy();release?.();connections.delete(stop);clearTimeout(timer)}
    socket.once('error',stop);socket.once('close',stop)
    try {
      const target=networkTarget('connect',req.url)
      const allowed=await begin(req,target,stop,abort.signal);release=allowed.release
      if(abort.signal.aborted)throw new Error('Cancelled')
      timer=setTimeout(stop,connectionMs);timer.unref?.()
      remote=connect({host:allowed.address.address,port:target.port,family:allowed.address.family})
      remote.once('error',stop);remote.once('close',stop)
      remote.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)remote.write(head);remote.pipe(socket);socket.pipe(remote)})
    } catch(error) { onError(error);if(!socket.destroyed)socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); release?.();connections.delete(stop) }
  }
  return { handleRequest,handleConnect,close:()=>{closed=true;for(const stop of [...connections])stop()} }
}

/** Only fixed control endpoints; never proxy arbitrary Hub URLs. */
export function hubEgressControl(upstream) {
  return async (action,token,operation,signal) => {
    const timeout=AbortSignal.timeout(action === 'authorize' ? 310_000 : 3000)
    const response=await fetch(new URL(`/api/internal/egress/${action}`,upstream),{
      method:'POST',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,
      headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(operation || {}),
    })
    if(!response.ok)throw new Error('Network authority denied')
    const result=await response.json()
    if(typeof result.runId!=='string'||!Number.isFinite(Date.parse(result.expiresAt))||!Array.isArray(result.protectedHosts))throw new Error('Invalid authority response')
    return result
  }
}
