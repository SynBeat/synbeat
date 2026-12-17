import { localText } from './language'
import type {ExecutionDeviceList} from '@synbeat/types'

export function appendDeviceRoster(current:ExecutionDeviceList,page:ExecutionDeviceList):ExecutionDeviceList{
  if(!current.next_cursor||page.next_cursor&&page.next_cursor<=current.next_cursor)throw new Error(localText("Device list changed. Refresh to continue.", "设备列表分页已变化，请刷新。"))
  const merge=<T extends {id:string}>(a:T[],b:T[])=>[...new Map([...a,...b].map(item=>[item.id,item])).values()]
  return {...page,computers:merge(current.computers,page.computers),phones:merge(current.phones,page.phones),grants:merge(current.grants,page.grants)}
}
