import {describe,expect,it} from 'vitest'
import {mcpNetworkOrigin} from './egressStored.js'

describe('MCP network approval destination',()=>{
  it.each([
    ['http://mcp.example.com/mcp','MCP.example.com:80','http://mcp.example.com'],
    ['https://mcp.example.com/mcp','mcp.example.com:443','https://mcp.example.com'],
    ['http://mcp.example.com:8080/mcp','mcp.example.com:8080','http://mcp.example.com:8080'],
    ['https://mcp.example.com:8443/mcp','mcp.example.com:8443','https://mcp.example.com:8443'],
  ])('resolves CONNECT against the pinned endpoint %s',(url,target,origin)=>{
    expect(mcpNetworkOrigin({kind:'connect',target},[{url}])).toBe(origin)
  })
  it('keeps unknown hosts and ports outside shared approvals',()=>{
    const mcps=[{url:'http://mcp.example.com/mcp'}]
    for(const target of ['other.example.com:80','mcp.example.com:443','mcp.example.com:8080'])
      expect(mcpNetworkOrigin({kind:'connect',target},mcps)).toBeUndefined()
  })
  it('requires an exact origin for explicit HTTP requests',()=>{
    const mcps=[{url:'http://mcp.example.com/mcp'}]
    expect(mcpNetworkOrigin({kind:'http',target:'http://mcp.example.com:80/other'},mcps)).toBe('http://mcp.example.com')
    expect(mcpNetworkOrigin({kind:'http',target:'https://mcp.example.com:80/mcp'},mcps)).toBeUndefined()
  })
  it('does not guess a protocol when pinned origins share a TCP destination',()=>{
    const mcps=[{url:'http://mcp.example.com/mcp'},{url:'https://mcp.example.com:80/mcp'}]
    expect(mcpNetworkOrigin({kind:'connect',target:'mcp.example.com:80'},mcps)).toBeUndefined()
  })
  it('shares an origin across multiple pinned servers at that origin',()=>{
    const mcps=[{url:'http://mcp.example.com/a'},{url:'http://mcp.example.com/b'}]
    expect(mcpNetworkOrigin({kind:'connect',target:'mcp.example.com:80'},mcps)).toBe('http://mcp.example.com')
  })
})
