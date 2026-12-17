import { request } from 'node:http'
import { REMOTE_TOOL_MAX_CALL_BYTES } from '@synbeat/types'

export function requestRemoteAcpTool(tool: string, args: Record<string, unknown>, callId: string, signal: AbortSignal): Promise<string> {
  const socketPath = process.env.SYNBEAT_ACP_TOOL_SOCKET
  const token = process.env.SYNBEAT_ACP_TOOL_TOKEN
  if (!socketPath || !token) throw new Error('Remote tools require a Hub run channel.')
  const body = JSON.stringify({ tool, callId, args })
  const length = Buffer.byteLength(body)
  if (length > REMOTE_TOOL_MAX_CALL_BYTES) throw new Error('Tool request is too large.')
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/', method: 'POST', agent: false, signal,
      headers: { authorization: token, 'content-length': length } }, async response => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of response) chunks.push(chunk)
        const result = Buffer.concat(chunks).toString('utf8')
        if (response.statusCode !== 200) throw new Error(result || 'Hub tool channel rejected the operation.')
        resolve(result)
      } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.end(body)
  })
}
