/** Deterministic Messages stream for native Harness acceptance; never contacts a provider. */
export function messagesFixture({ model, id='fixture', text='Fixture complete.', thinking='Fixture reasoning.', tool }) {
  const events=[]
  const send=(type,value)=>events.push(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
  send('message_start',{message:{id,type:'message',role:'assistant',content:[],model,stop_reason:null,stop_sequence:null,usage:{input_tokens:12,output_tokens:0}}})
  send('content_block_start',{index:0,content_block:{type:'thinking',thinking:''}})
  send('content_block_delta',{index:0,delta:{type:'thinking_delta',thinking}})
  send('content_block_stop',{index:0})
  if(tool){
    send('content_block_start',{index:1,content_block:{type:'tool_use',id:`${id}-tool`,name:tool.name,input:{}}})
    send('content_block_delta',{index:1,delta:{type:'input_json_delta',partial_json:JSON.stringify(tool.input)}})
  } else {
    send('content_block_start',{index:1,content_block:{type:'text',text:''}})
    send('content_block_delta',{index:1,delta:{type:'text_delta',text}})
  }
  send('content_block_stop',{index:1})
  send('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}})
  send('message_stop',{})
  return events.join('')
}
