import type { NativeViewPiece } from '@synbeat/types'

// A reader belongs to one HTTP request. Never join pieces across a reconnect,
// a chat switch or two successive progress events.
export function nativeViewReader(){
  let size=0
  const parts:string[]=[]
  return (body:unknown,end:boolean):unknown=>{
    const value=body as Partial<NativeViewPiece>|undefined
    if(value?.kind!=='native.part'){
      if(size)throw Error('Incomplete native reply')
      return body
    }
    if(value.offset!==size||typeof value.text!=='string'||!value.text.length||
        value.text.length>64*1024||typeof value.last!=='boolean'||(end&&!value.last))
      throw Error('Invalid native reply sequence')
    size+=value.text.length
    // Bound one untrusted logical frame, never the length of a conversation.
    if(size>16*1024*1024)throw Error('Invalid native reply length')
    parts.push(value.text)
    if(!value.last)return
    const decoded:unknown=JSON.parse(parts.join(''))
    parts.length=0
    size=0
    return decoded
  }
}
