import {expect,it} from 'vitest'
import {modelCapabilities,knownModelCapability,officialModelOutputTokens,officialModelOutputTokenCeiling,OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS} from './model-capabilities'
it('keeps per-model capacity without requiring image input metadata',()=>{
 expect(modelCapabilities({custom:{contextWindow:200000,maxOutputTokens:65536,reasoning:true},vision:{imageInput:true}})).toEqual({custom:{contextWindow:200000,maxOutputTokens:65536,reasoning:true},vision:{imageInput:true}})
 expect(modelCapabilities({invalid:{maxOutputTokens:Infinity,contextWindow:-1},text:{imageInput:false,maxOutputTokens:0}})).toEqual({text:{imageInput:false}})
 expect(knownModelCapability('glm-5.3-flash')).toMatchObject({maxOutputTokens:131072,thinkingRequired:true})
 expect(DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS).toBe(officialModelOutputTokens(8192))
})
it('accepts only whole output budgets inside the beta-pool range and lets a deployment lower the ceiling',()=>{
 for(const value of [1024,'8192',32768])expect(officialModelOutputTokens(value)).toBe(Number(value))
 for(const value of [1023,32769,4096.5,'','abc',null,undefined,NaN])expect(officialModelOutputTokens(value)).toBeUndefined()
 expect(officialModelOutputTokenCeiling({})).toBe(OFFICIAL_MODEL_MAX_OUTPUT_TOKENS)
 expect(officialModelOutputTokenCeiling({SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS:' 16384 '})).toBe(16384)
 for(const value of ['0','4096.5','abc','99999'])expect(()=>officialModelOutputTokenCeiling({SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS:value})).toThrow('SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS')
})
