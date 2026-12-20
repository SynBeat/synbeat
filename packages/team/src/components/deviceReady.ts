import {useState,useCallback} from 'react'
import {api} from '../api'
import {localText as t} from '../language'

type Service='native'|'folders'
type Stage=Awaited<ReturnType<typeof api.localFolderStatus>>['stage']

export function deviceMessage(stage?:Stage,service:Service='folders'){
  if(service==='native'&&stage==='unavailable')return t('Local tools are temporarily unavailable. Try again later.','本机工具暂不可用，请稍后重试。')
  return stage==='verifying'?t('Checking the local runtime…','正在校验本机运行环境…')
    :stage==='restoring'?t('Checking saved folder permissions…','正在核对已保存的目录授权…')
    :stage==='registering'?t('Connecting this device…','正在连接这台设备…')
    :stage==='unavailable'?t('Local folders are temporarily unavailable. Try again later.','本机目录暂不可用，请稍后重试。')
    :stage==='failed'?t('Could not connect this device. Check your network and try again.','设备连接失败，请检查网络后重试。')
    :stage==='disconnected'?t('Waiting for the execution service to reconnect…','等待本机执行服务重新连接…'):''
}

function pause(signal:AbortSignal,ms:number){
  signal.throwIfAborted()
  return new Promise<void>((resolve,reject)=>{
    const finish=()=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',finish)
      unsubscribe?.()
      if(signal.aborted)reject(signal.reason)
      else resolve()
    }
    const timer=setTimeout(finish,ms)
    const unsubscribe=typeof window!=='undefined'?window.synbeatDesktop?.onExecutionStageChanged?.(finish):undefined
    signal.addEventListener('abort',finish,{once:true})
  })
}

export async function waitForService(service:Service,signal:AbortSignal,notify?:(stage:Stage)=>void){
  for(let i=0;;i++){
    signal.throwIfAborted()
    const state=await api.localFolderStatus(signal)
    signal.throwIfAborted()
    let stage=state.stage
    if(service==='native'){
      // A desktop from before the combined status API only exposes native readiness separately.
      const ready=state.native??(await api.nativeReadiness(signal)).ready
      stage=ready?'ready':state.nativeStage==='ready'?'registering':state.nativeStage??(stage==='failed'?'failed':stage==='verifying'?'verifying':'registering')
    }
    signal.throwIfAborted()
    notify?.(stage)
    if(stage==='ready')return true
    if(stage==='failed'||stage==='unavailable')return false
    await pause(signal,i<15?800:4000)
  }
}

export function useDeviceReady(service:Service){
  const [stage,setStage]=useState<Stage>()
  const wait=useCallback((signal:AbortSignal)=>waitForService(service,signal,setStage),[service])
  return {stage,setStage,wait,message:deviceMessage(stage,service)}
}
