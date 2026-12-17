// The wire format can carry large structured reads. Model-facing command
// output and persisted tool previews have a smaller, separate budget.
export const TURN_MESSAGE_BYTES = 256 * 1024
export const TURN_MAX_MESSAGES = 2000
export const TURN_JSON_BYTES = 2 * 1024 * 1024
export const TURN_STREAM_BYTES = TURN_JSON_BYTES / 2
export const TOOL_INLINE_BYTES = TURN_MESSAGE_BYTES / 8
export const TOOL_TRANSCRIPT_BYTES = TURN_STREAM_BYTES / 2

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', {ignoreBOM:true})
/** Keep both ends on UTF-8 boundaries, including command status at the end. */
export function toolPreview(value:string, limit=TOOL_INLINE_BYTES):string {
  const bytes=encoder.encode(value)
  if(bytes.length<=limit)return value
  const marker='\n[tool preview truncated]\n'
  const half=Math.floor((limit-marker.length)/2)
  if(half<1)return ''
  let end=half,start=bytes.length-half
  while((bytes[end]&192)===128)end--
  while((bytes[start]&192)===128)start++
  return decoder.decode(bytes.subarray(0,end))+marker+decoder.decode(bytes.subarray(start))
}
