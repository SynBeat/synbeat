import {describe,expect,it} from 'vitest'
import type {Room} from './api'
import {roomPermissionSurface,roomTaskBackend} from './roomExecutionAuthority'

describe('SQL room permission authority',()=>{
  const room={id:'room',execution_capabilities:{cloud_tasks:true}} as Room
  it('uses individual owner consent on both web and desktop SQL clients',()=>{
    expect(roomPermissionSurface(room,true,false)).toBe('agent-consent')
    expect(roomPermissionSurface(room,true,true)).toBe('agent-consent')
  })
  it('does not fall back to old group or device authority if SQL execution is unavailable',()=>{
    expect(roomPermissionSurface({...room,execution_capabilities:undefined},true,false)).toBe('unavailable')
    expect(roomPermissionSurface({...room,execution_capabilities:{cloud_tasks:false}},true,true)).toBe('unavailable')
  })
  it('preserves legacy local and group controls outside SQL',()=>{
    expect(roomPermissionSurface(room,false,true)).toBe('local')
    expect(roomPermissionSurface(room,false,false)).toBe('legacy-group')
  })
  it('selects SQL tasks only when the room and Hub support them',()=>{
    const sql={postgres_identity_preview:true,unsafe_bypass_allowed:false,private_execution_control:true}
    expect(roomTaskBackend(room,sql)).toBe('cloud')
    expect(roomTaskBackend(room,{...sql,private_execution_control:false})).toBe('unavailable')
    expect(roomTaskBackend({...room,execution_capabilities:undefined},sql)).toBe('unavailable')
    expect(roomTaskBackend({...room,execution_capabilities:undefined},undefined)).toBe('legacy')
  })
})
