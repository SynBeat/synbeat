import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {describe,expect,it} from 'vitest'
import {readPostgresCloudConfiguration} from './postgresCloudRuntime.js'

const configured=():NodeJS.ProcessEnv=>({
  SYNBEAT_CLOUD_TOOLS_ENABLED:'true',SYNBEAT_RUNTIME_EXECUTION_MODE:'sandbox',
  SYNBEAT_RUNTIME_IMAGE:'runtime@sha256:'+'a'.repeat(64),SYNBEAT_GVISOR_RUNTIME:'runsc',
  SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND:join(tmpdir(),'trusted-quota-helper'),
  SYNBEAT_PG_WORKSPACE_ROOT:join(tmpdir(),'sql-workspaces'),SYNBEAT_PG_SANDBOX_PROVIDER_KEY:'node-a/docker',
})
describe('PostgreSQL cloud configuration',()=> {
  it('requires an isolated HTTPS gateway and protected Hub address before enabling SQL network tools',()=>{
    const env={...configured(),SYNBEAT_SANDBOX_PUBLIC_NETWORK:'true',SYNBEAT_SANDBOX_GATEWAY_CONTAINER:'gateway',
      SYNBEAT_MODEL_GATEWAY_URL:'https://gateway.example.com',SYNBEAT_MODEL_GATEWAY_CA_CERT:join(tmpdir(),'gateway.pem'),SYNBEAT_HUB_PUBLIC_URL:'https://hub.example.com'}
    expect(readPostgresCloudConfiguration(env).egress).toEqual({proxyOrigin:'https://gateway.example.com',gatewayContainer:'gateway',gatewayCaCert:env.SYNBEAT_MODEL_GATEWAY_CA_CERT})
    for(const override of [{SYNBEAT_SANDBOX_GATEWAY_CONTAINER:''},{SYNBEAT_MODEL_GATEWAY_URL:'http://gateway.example.com'},
      {SYNBEAT_MODEL_GATEWAY_CA_CERT:'relative.pem'},{SYNBEAT_HUB_PUBLIC_URL:''}])expect(()=>readPostgresCloudConfiguration({...env,...override})).toThrow()
  })
  it('configures offline tools without a legacy database path or shared model network',()=> {
    expect(readPostgresCloudConfiguration(configured())).toMatchObject({providerKey:'node-a/docker',runtime:'runsc',capacity:4,idleMs:600000,pids:512})
  })
  it('keeps production tools offline with public networking disabled and no gateway configuration',()=>{
    const config=readPostgresCloudConfiguration({...configured(),NODE_ENV:'production',SYNBEAT_SANDBOX_PUBLIC_NETWORK:'false',
      SYNBEAT_SANDBOX_MODEL_NETWORK:'',SYNBEAT_SANDBOX_GATEWAY_CONTAINER:'',SYNBEAT_MODEL_GATEWAY_URL:'',SYNBEAT_MODEL_GATEWAY_CA_CERT:''})
    expect(config.egress).toBeUndefined()
    expect(config.runtime).toBe('runsc')
  })
  it.each([
    {SYNBEAT_CLOUD_TOOLS_ENABLED:'false'},
    {SYNBEAT_RUNTIME_EXECUTION_MODE:'local',SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME:'true'},
    {SYNBEAT_RUNTIME_IMAGE:'runtime:latest'},
    {SYNBEAT_GVISOR_RUNTIME:'runc'},
    {SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND:'relative-helper'},
    {SYNBEAT_PG_WORKSPACE_ROOT:'relative-directory'},
    {SYNBEAT_PG_SANDBOX_PROVIDER_KEY:''},
    {SYNBEAT_CLOUD_TOOLS_MAX_RUNS:'33'},
    {SYNBEAT_SANDBOX_IDLE_SECONDS:'1801'},
    {SYNBEAT_CLOUD_TOOLS_PIDS_LIMIT:'255'},
  ])('refuses an unsafe or incomplete cloud deployment configuration: %j',override=> {
    expect(()=>readPostgresCloudConfiguration({...configured(),...override})).toThrow()
  })
})
