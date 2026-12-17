import { expect, it } from 'vitest'
import { projectPrivateSubagentHistory } from './privateSubagentHistory.js'

it('restores completed child cards between the request and answer with stable IDs',()=>{
  const start=Date.parse('2026-11-14T00:00:00Z')
  const rows=[{id:1,run_id:'r',role:'user',content:'delegate',created_at:new Date(start).toISOString()},
    {id:2,run_id:'r',role:'assistant',content:'done',created_at:new Date(start+30).toISOString()}]
  const task={id:'r',state:'completed',ended_at:new Date(start+30).toISOString(),snapshot_json:JSON.stringify({events:[{kind:'tool',name:'subagent',id:'child',input:'{"label":"检查","task":"核对"}',state:'completed',result:'410',startedAt:start+10,endedAt:start+20}]})}
  const restored=projectPrivateSubagentHistory(rows,[task])
  expect(restored.map(row=>row.role)).toEqual(['user','toolCall','toolResult','assistant'])
  expect(restored[2]).toMatchObject({tool_name:'subagent',tool_call_id:'child',content:'410',is_error:false})
  expect(projectPrivateSubagentHistory(rows,[task])).toEqual(restored)
  expect(projectPrivateSubagentHistory(restored,[task])).toEqual(restored)
  expect(rows).toHaveLength(2)
  expect(projectPrivateSubagentHistory(rows,[{...task,id:'another-run'}])).toEqual(rows)
})

it('does not invent success when a finished parent lacks a child terminal event',()=>{
  const rows=[{id:1,run_id:'r',role:'user',created_at:'2026-11-14T00:00:00Z'}]
  const restored=projectPrivateSubagentHistory(rows,[{id:'r',state:'cancelled',ended_at:'2026-11-14T00:01:00Z',snapshot_json:JSON.stringify({events:[{kind:'tool',name:'subagent',id:'child',input:'{}',state:'running',result:'partial',startedAt:Date.parse(rows[0].created_at)+1}]})}])
  expect(restored.at(-1)).toMatchObject({role:'toolResult',is_error:true,content:'partial\n父任务已停止，子任务已结束。'})
})
