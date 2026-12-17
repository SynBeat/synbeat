import { describe,expect,it } from 'vitest'
import { MODEL_PROVIDER_KINDS,localModelBase,modelFamily } from './model-routing.js'

describe('shared model routing',()=>{
  for(const harness of ['pi','dsh','opencode','hermes'])for(const provider of MODEL_PROVIDER_KINDS){
    it(`${harness} uses the configured ${provider} protocol`,()=>{
      const expected=provider==='anthropic'||harness==='dsh'&&provider==='deepseek'?'messages':'chat'
      expect(modelFamily(harness,provider)).toBe(expected)
      expect(localModelBase(harness,provider)).toBe(`https://model.synbeat.invalid${expected==='chat'?'/v1':''}`)
    })
  }
})
