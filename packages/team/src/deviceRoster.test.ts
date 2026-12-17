import {describe,it,expect} from 'vitest'
import {appendDeviceRoster} from './deviceRoster'
import type {ExecutionDeviceList} from '@synbeat/types'
const empty:ExecutionDeviceList={cloud_available:false,computers:[],phones:[],grants:[]}
describe('device roster pagination',()=>{
  it('retains computers when later pages contain their grants or phones and updates duplicates',()=>{
    const computer={id:'a',name:'Office',platform:'win32' as const,online:true,last_seen_at:'now'}
    const page=appendDeviceRoster({...empty,computers:[computer],next_cursor:'c:a'},
      {...empty,computers:[{...computer,online:false}],phones:[{id:'phone',platform:'android',online:true,last_seen_at:'now'}],next_cursor:null})
    expect(page.computers).toEqual([{...computer,online:false}]);expect(page.phones).toHaveLength(1);expect(page.next_cursor).toBeNull()
  })
  it('rejects looping and backwards cursors instead of showing an incomplete success',()=>{
    for(const next_cursor of ['c:a','c:0'])expect(()=>appendDeviceRoster({...empty,next_cursor:'c:a'},{...empty,next_cursor})).toThrow()
    expect(()=>appendDeviceRoster(empty,empty)).toThrow()
  })
})
