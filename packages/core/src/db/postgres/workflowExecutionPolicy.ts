import type {ExecutionPolicy,Station} from '../../engine/graph.js'
import {ExecutionStoreError} from './executions.js'

export function workflowExecutionPolicy(station:Station):ExecutionPolicy|undefined {
  const p=station.execution_policy
  if(p===undefined)return
  const invalid=():never=>{throw new ExecutionStoreError(422,'执行策略需要有效的超时与重试配置；只有智能体任务可以自动重试。')}
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['timeout_seconds','retry'].includes(k))||!Object.keys(p).length)return invalid()
  if(!['agent_task','human_task','approval_task','wait_task'].includes(station.type!)||station.type==='wait_task'&&station.wait_policy?.mode!=='manual')return invalid()
  if(p.timeout_seconds!==undefined&&(!Number.isInteger(p.timeout_seconds)||p.timeout_seconds<1||p.timeout_seconds>604800))return invalid()
  if(p.retry!==undefined){
    const r=p.retry
    if(station.type!=='agent_task'||!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['max_attempts','strategy','delay_seconds','max_delay_seconds'].includes(k))||
      !Number.isInteger(r.max_attempts)||r.max_attempts<1||r.max_attempts>10||r.strategy!==undefined&&!['fixed','exponential'].includes(r.strategy))return invalid()
    for(const v of [r.delay_seconds,r.max_delay_seconds])if(v!==undefined&&(!Number.isInteger(v)||v<0||v>86400))return invalid()
    if(r.max_delay_seconds!==undefined&&r.max_delay_seconds<(r.delay_seconds??0))return invalid()
  }
  return {...p,...(p.retry?{retry:{...p.retry}}:{})}
}

export function workflowRetryDelay(policy:ExecutionPolicy,attempt:number){
  const r=policy.retry!
  return Math.min((r.delay_seconds??0)*(r.strategy==='exponential'?2**(attempt-1):1),r.max_delay_seconds??86400)
}
