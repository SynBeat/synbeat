import { expect,it,vi } from 'vitest'
import { RuntimeSteeringQueue } from './runtimeSteering.js'
it('waits for consumption and reconciles early delivery without crossing a tool boundary',()=>{
  const consume=vi.fn(),queue=new RuntimeSteeringQueue(consume)
  queue.accepted({message:'先做第二项',mode:'steer',requestId:'one'},true)
  expect(consume).not.toHaveBeenCalled()
  queue.delivered('先做第二项','steer')
  expect(consume).toHaveBeenCalledExactlyOnceWith({message:'先做第二项',mode:'steer',requestId:'one'})
  queue.delivered('early','steer')
  queue.accepted({message:'early',mode:'steer',requestId:'two'},true)
  expect(consume).toHaveBeenCalledTimes(2)
  queue.accepted({message:'ACP','mode':'steer',requestId:'three'},false)
  expect(consume).toHaveBeenCalledTimes(3)
})
