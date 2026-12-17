import { remoteCommandPolicy, MCP_TOOL_DESCRIPTION, MCP_TOOL_PARAMETERS } from '@synbeat/types'
const string = { type: 'string' }
export function remoteToolSchemas(device=false) {
  const policy=remoteCommandPolicy(device)
  return {
    mcp:{description:MCP_TOOL_DESCRIPTION,required:MCP_TOOL_PARAMETERS.required,properties:MCP_TOOL_PARAMETERS.properties},
  read: {
    description: 'Read a text file in the selected execution environment. Use relative workspace paths and line ranges for long files.',
    required: ['path'], properties: { path: string, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 2000 } },
  },
  write: {
    description: 'Write a file in the selected execution environment.',
    required: ['path', 'content'], properties: { path: string, content: string },
  },
  edit: {
    description: 'Replace a unique exact text match in a file in the selected execution environment.',
    required: ['path', 'old_text', 'new_text'], properties: { path: string, old_text: string, new_text: string },
  },
  bash: {
    description: policy.hint + ' Run a foreground command in the selected workspace using its shell syntax. Only use the advertised execution scopes. If the result is uncertain, ask the owner to inspect before retrying.',
    required: ['command'], properties: { command: string, timeout: { type: 'integer', minimum: 1, maximum: policy.maximum }, execution_scope: { type: 'string', enum: device ? ['workspace', 'computer'] : ['workspace'] }, justification: string },
  },
  }
}
