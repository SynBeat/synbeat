import {describe,expect,it,vi} from 'vitest'
import {nativeFailureReasons,nativeToolNames,NativeToolError,type NativeToolKind} from '@synbeat/types'
import {serviceError} from './serviceErrors'
const locale=vi.hoisted(()=>({language:'en'}))
vi.mock('./language',()=>({currentLanguage:()=>locale.language}))
describe.each(Object.keys(nativeToolNames) as NativeToolKind[])('%s failure messages',tool=>{
  it('does not display malformed or unsupported diagnostic codes',()=>{
    for(const code of ['native-tool/'+tool+'/turn/private','native-tool/'+tool+'/private','native-tool/private/start']){
      expect(serviceError(code)).not.toMatch(/native-tool|private/)
    }
  })
  it.each(['en','zh-CN'])('renders every public issue in %s without exposing underlying CLI details',language=>{
    locale.language=language
    for(const reason of nativeFailureReasons){
      const message=serviceError(new NativeToolError(tool,reason,'private cli output').publicCode)
      expect(message).toContain(nativeToolNames[tool])
      expect(message).not.toMatch(/native-tool|private cli output|\{tool\}/)
      expect(/[\u4e00-\u9fff]/.test(message)).toBe(language==='zh-CN')
    }
  })
})
