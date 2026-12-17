import http, { type Server } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'

/** Stable loopback proxy; only the live Run capability reaches the TLS gateway. */
export class ExecutorEgressBridge {
  private server?: Server
  private authority?: { token: string; expiresAt: number }
  private expiry?: ReturnType<typeof setTimeout>
  private readonly operations = new Set<() => void>()
  private readonly previousEnvironment = new Map<string, string | undefined>()
  private readonly projectedEnvironment = new Map<string, string>()
  constructor(private readonly origin: string, private readonly ca?: string | Buffer) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('Egress bridge requires an exact HTTPS proxy origin.')
  }

  async start(projectEnvironment = true): Promise<string> {
    const proxy = new URL(this.origin)
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g,'')
    await new Promise<void>((resolve,reject)=>{
      const probe=https.get(new URL('/.well-known/synbeat-egress',proxy),{...(this.ca?{ca:this.ca}:{}),timeout:3000,agent:false},res=>{
        const chunks:Buffer[]=[];let bytes=0
        res.on('data',chunk=>{bytes+=chunk.length;if(bytes>1024)probe.destroy(new Error('Invalid gateway capability response'));else chunks.push(chunk)})
        res.on('error',reject)
        res.on('end',()=>{try{if(res.statusCode!==200||JSON.parse(Buffer.concat(chunks).toString()).egressProxyVersion!==1)throw new Error();resolve()}catch{reject(new Error('Gateway does not support public network. Upgrade and enable the gateway first.'))}})
      })
      probe.once('timeout',()=>probe.destroy(new Error('Gateway capability check timed out')));probe.once('error',reject)
    })
    const active = () => this.authority && this.authority.expiresAt > Date.now() ? this.authority : undefined
    const options = (method: string, path: string, headers: http.OutgoingHttpHeaders, token: string) => ({
      hostname: proxyHost, port: proxy.port || 443, method, path, agent: false as const,
      // An HTTP proxy receives the public destination in Host. TLS must still
      // verify the configured gateway, never derive SNI from that Host header.
      servername: isIP(proxyHost) ? '' : proxyHost,
      ...(this.ca ? { ca: this.ca } : {}), headers: { ...headers, 'proxy-authorization': `Bearer ${token}` },
    })
    this.server = http.createServer((req,res) => {
      const authority = active()
      if (!authority || !/^https?:\/\//i.test(req.url || '')) { res.writeHead(403).end(); return }
      const outgoing = https.request(options(req.method || 'GET',req.url!,req.headers,authority.token), incoming => {
        if (this.authority !== authority) { incoming.destroy();res.destroy();return }
        res.writeHead(incoming.statusCode || 502,incoming.headers)
        incoming.once('error',()=>res.destroy());incoming.pipe(res)
      })
      const stop=()=>{outgoing.destroy();if(!res.writableEnded)res.destroy();this.operations.delete(stop)}
      this.operations.add(stop);res.once('close',stop);res.once('error',stop);req.once('aborted',stop);req.once('error',stop)
      outgoing.once('error',()=>{if(!res.headersSent)res.writeHead(502).end();else res.destroy()})
      req.pipe(outgoing)
    })
    this.server.on('connect',(req,socket,head) => {
      const authority=active()
      if(!authority){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return}
      const outgoing=https.request(options('CONNECT',req.url || '',{},authority.token))
      let remote: import('node:stream').Duplex | undefined
      const stop=()=>{outgoing.destroy();remote?.destroy();socket.destroy();this.operations.delete(stop)}
      this.operations.add(stop);socket.once('close',stop);socket.once('error',stop)
      outgoing.once('connect',(response,upstream,remoteHead)=>{
        remote=upstream
        if(this.authority!==authority){stop();return}
        if(response.statusCode!==200){
          // Preserve a terminal proxy rejection. A bare socket close looks
          // retryable to ProxyAgent and hides policy denials until MCP timeout.
          const status=response.statusCode && response.statusCode>=400 && response.statusCode<=599 ? response.statusCode : 502
          upstream.destroy()
          socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Proxy Error'}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
          return
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if(remoteHead.length)socket.write(remoteHead)
        if(head.length)upstream.write(head)
        upstream.once('error',stop);upstream.once('close',stop);upstream.pipe(socket);socket.pipe(upstream)
      })
      outgoing.once('error',stop);outgoing.end()
    })
    await new Promise<void>((resolve,reject)=>{this.server!.once('error',reject);this.server!.listen(0,'127.0.0.1',resolve)})
    const address=this.server.address()
    if(!address || typeof address==='string')throw new Error('Egress bridge did not bind.')
    const url=`http://127.0.0.1:${address.port}`
    if (projectEnvironment) {
      for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])this.project(key,url)
      for(const key of ['NO_PROXY','no_proxy'])this.project(key,`127.0.0.1,localhost,::1,${proxy.hostname}`)
    }
    return url
  }

  private project(name: string,value: string): void {
    this.previousEnvironment.set(name,process.env[name]);this.projectedEnvironment.set(name,value);process.env[name]=value
  }
  authorize(token: string,expiresAt: string): void {
    this.clear()
    this.authority={token,expiresAt:0}
    this.refresh(token,expiresAt)
  }
  // Only after a verified same-run renewal. Preserve existing tunnel identity.
  refresh(token: string,expiresAt: string): void {
    if(!this.authority) return
    const lifetime=Date.parse(expiresAt)-Date.now()
    if(!Number.isFinite(lifetime)||lifetime<=0){this.clear();throw new Error('Egress authority expired.')}
    clearTimeout(this.expiry)
    Object.assign(this.authority,{token,expiresAt:Date.parse(expiresAt)})
    this.expiry=setTimeout(()=>this.clear(),Math.min(lifetime,2_147_483_647));this.expiry.unref?.()
  }
  clear(): void {
    this.authority=undefined;clearTimeout(this.expiry)
    for(const stop of [...this.operations])stop()
  }
  async close(): Promise<void> {
    this.clear()
    for(const [name,previous] of this.previousEnvironment)if(process.env[name]===this.projectedEnvironment.get(name)){
      if(previous===undefined)delete process.env[name];else process.env[name]=previous
    }
    this.previousEnvironment.clear();this.projectedEnvironment.clear()
    const server=this.server;this.server=undefined
    if(server)await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()})
  }
}
