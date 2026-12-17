import {describe,it,expect} from 'vitest'
import {roomMentions,hasMention,resolveRoomMentions} from '@synbeat/types'
import {removePickedMention,mentionAt,replaceMention,rebasePicks} from './roomComposer'

describe('room composer and dispatch',()=>{
  it('matches Chinese names next to English text and isolates punctuation and unknown names',()=>{
    expect(roomMentions('hello@通用助理，@未知。',['通用','通用助理'])).toEqual([
      {start:5,end:10,name:'通用助理',known:true},{start:11,end:14,name:'未知',known:false},
    ])
    expect(hasMention('hello@通用助理','通用助理')).toBe(true)
    expect(hasMention('你好@aero 处理一下','aero')).toBe(true)
    expect(roomMentions('user@aero mail bob@aero@example.com a@通用助理.cn',['aero','example','通用助理'])).toEqual([])
  })
  it('preserves suffix, caret and picked identity across edits before the mention',()=>{
    const draft='hello@通 后面的字'
    expect(mentionAt(draft,7)).toEqual({start:5,end:7,query:'通'})
    const result=replaceMention(draft,5,7,'通用助理')
    expect(result).toEqual({value:'hello@通用助理 后面的字',start:5,caret:11})
    const picks=[{start:5,name:'通用助理',kind:'agent' as const,id:'a'}]
    expect(rebasePicks(result.value,'前'+result.value,picks)[0].start).toBe(6)
    expect(rebasePicks(result.value,'hello@其他 后面的字',picks)).toEqual([])
  })
  it('separates a selected ASCII agent from a mailbox and supports spaces in names',()=>{
    const result=replaceMention('hello@',5,6,'Agent One')
    expect(result.value).toBe('hello @Agent One ')
    expect(result.caret).toBe(result.value.length)
    expect(roomMentions(result.value,['Agent','Agent One'])[0].name).toBe('Agent One')
  })
})

it('requires an explicit identity for names shared by a person and an agent',()=>{
  const roster=[{name:'同名',kind:'user' as const,id:'u'},{name:'同名',kind:'agent' as const,id:'a'}]
  expect(resolveRoomMentions('@同名',roster,[]).error).toBe('ambiguous')
  expect(resolveRoomMentions('@同名',roster,[{start:0,kind:'user',id:'u'}]).entities?.[0]).toMatchObject({kind:'user',id:'u'})
  expect(resolveRoomMentions('@同名',roster,[{start:0,kind:'agent',id:'u'}]).error).toBe('invalid')
  expect(resolveRoomMentions('hello@Agent',[{name:'Agent',kind:'agent',id:'a'}],[{start:5,kind:'agent',id:'a'}]).entities?.[0].kind).toBe('agent')
})

it('deletes only the picked item at the caret without touching manually typed text',()=>{
  const picks=[{kind:'agent' as const,id:'a',start:3,name:'助理'}]
  expect(removePickedMention('@甲 @助理 后文',7,picks)).toEqual({value:'@甲 后文',caret:3})
  expect(removePickedMention('@甲 @助理 后文',2,picks)).toBeUndefined()
})
