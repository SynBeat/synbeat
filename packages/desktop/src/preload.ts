import { contextBridge, ipcRenderer } from 'electron'
import { exposeDesktopWorkspace } from '@synbeat/local-workspace/desktopWorkspacePreload'
import type { TeamDesktopBridge } from '@synbeat/types'

if (process.platform === 'darwin') {
  window.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.macWindow = 'true' }, { once: true })
  ipcRenderer.on('synbeat:mac:fullscreen', (_event: unknown, full: unknown) => {
    if (full === true) document.documentElement.dataset.macFullscreen = 'true'
    else delete document.documentElement.dataset.macFullscreen
  })
}
if (process.platform !== 'linux') exposeDesktopWorkspace({ contextBridge, ipcRenderer })
const desktop: TeamDesktopBridge = Object.freeze({
  version: 1, apiOrigin: 'synbeat://team',
  onExecutionStageChanged(listener:()=>void){
    const receive=()=>listener()
    ipcRenderer.on('synbeat:execution:stage',receive)
    return ()=>ipcRenderer.removeListener('synbeat:execution:stage',receive)
  },
  onNativeActivity(listener:(agent:string,session:string,working?:boolean)=>void){
    const receive=(_event:unknown,agent:unknown,session:unknown,working:unknown)=>{
      if(typeof agent==='string'&&typeof session==='string')listener(agent,session,typeof working==='boolean'?working:undefined)
    }
    ipcRenderer.on('synbeat:native:changed',receive)
    return ()=>ipcRenderer.removeListener('synbeat:native:changed',receive)
  },
  onHubEvent(listener: (data: string) => void) {
    const receive = (_event: unknown, data: unknown) => { if (typeof data === 'string' && data.length <= 256_000) listener(data) }
    ipcRenderer.on('synbeat:hub:event', receive)
    return () => ipcRenderer.removeListener('synbeat:hub:event', receive)
  },
})
contextBridge.exposeInMainWorld(process.platform === 'linux' ? 'synbeatHubDesktop' : 'synbeatDesktop', desktop)

window.addEventListener('DOMContentLoaded', () => {
  const sendLanguage = () => {
    const language = document.documentElement.lang
    if (language === 'en' || language === 'zh-CN') ipcRenderer.send('synbeat:language', language)
  }
  new MutationObserver(sendLanguage).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  sendLanguage()
}, { once: true })
