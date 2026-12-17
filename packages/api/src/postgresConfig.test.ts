import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {generateKeyPairSync} from 'node:crypto'
import {describe,expect,it} from 'vitest'
import {readDatabaseBackend,readPostgresServerConfiguration} from './postgresConfig.js'

const configured=():NodeJS.ProcessEnv=>({SYNBEAT_DATABASE_BACKEND:'postgres',HUB_SECRET_KEY:'fixture-only',
  SYNBEAT_PG_RUNTIME_URL:'postgres://runtime:synthetic@localhost/fixture',SYNBEAT_PG_IDENTITY_URL:'postgres://identity:synthetic@localhost/fixture',
  SYNBEAT_PG_MODEL_URL:'postgres://model:synthetic@localhost/fixture',SYNBEAT_PG_EXECUTION_MAINTENANCE_URL:'postgres://maintenance:synthetic@localhost/fixture',
  SYNBEAT_PG_WORKSPACE_ROOT:join(tmpdir(),'sql-workspaces'),SYNBEAT_MODEL_CREDENTIAL_ACTIVE_KEY:'fixture',SYNBEAT_MODEL_CREDENTIAL_KEYS:JSON.stringify({fixture:Buffer.alloc(32,1).toString('base64')})})
describe('PostgreSQL service configuration',()=>{
  it('defaults to PostgreSQL and refuses the retired SQLite backend',()=>{
    expect(readDatabaseBackend({})).toBe('postgres')
    expect(readDatabaseBackend(configured())).toBe('postgres')
    expect(()=>readDatabaseBackend({SYNBEAT_DATABASE_BACKEND:'sqlite'})).toThrow('requires PostgreSQL')
    expect(()=>readDatabaseBackend({SYNBEAT_DATABASE_BACKEND:'postgre'})).toThrow('requires PostgreSQL')
    expect(readPostgresServerConfiguration(configured())).toMatchObject({poolMax:10,cloudEnabled:false})
  })
  it.each([
    {SYNBEAT_PG_MODEL_URL:'postgres://model:synthetic@localhost/other'},
    {SYNBEAT_PG_MODEL_URL:'postgres://runtime:synthetic@localhost/fixture'},
    {SYNBEAT_PG_MIGRATION_URL:'postgres://owner:synthetic@localhost/fixture'},
    {SYNBEAT_PG_RUNTIME_URL:'not-a-url'}, {HUB_SECRET_KEY:''}, {SYNBEAT_PG_WORKSPACE_ROOT:'relative'},
    {SYNBEAT_PG_POOL_MAX:'65'}, {SYNBEAT_MODEL_CREDENTIAL_KEYS:'{}'},
    {SYNBEAT_MODEL_CREDENTIAL_KEYS:JSON.stringify({fixture:'not-a-key'})},
    {SYNBEAT_CLOUD_TOOLS_ENABLED:'true'}, {SYNBEAT_CLOUD_TOOLS_ENABLED:'yes'},
  ])('refuses incomplete or mixed-role service settings: %j',override=>{
    expect(()=>readPostgresServerConfiguration({...configured(),...override})).toThrow()
  })
  it('redacts bad database URL and key values in configuration errors',()=>{
    for(const override of [{SYNBEAT_PG_RUNTIME_URL:'private-password'},{SYNBEAT_MODEL_CREDENTIAL_KEYS:'private-password'}]){
      try{readPostgresServerConfiguration({...configured(),...override});throw new Error('expected rejection')}
      catch(error){expect(String(error)).not.toContain('private-password')}
    }
  })
  it('validates the signing key pair before admitting work and bounds dispatch capacity',()=>{
    const pair=generateKeyPairSync('ed25519'),privateKey=pair.privateKey.export({type:'pkcs8',format:'pem'}).toString(),publicKey=pair.publicKey.export({type:'spki',format:'pem'}).toString()
    const env={...configured(),SYNBEAT_CLOUD_TOOLS_ENABLED:'true',SYNBEAT_RUN_GRANT_PRIVATE_KEY:privateKey,SYNBEAT_RUN_GRANT_PUBLIC_KEY:publicKey,SYNBEAT_CLOUD_TOOLS_MAX_RUNS:'2'}
    expect(readPostgresServerConfiguration(env)).toMatchObject({cloudEnabled:true,capacity:2})
    expect(()=>readPostgresServerConfiguration({...env,SYNBEAT_RUN_GRANT_PRIVATE_KEY:'invalid'})).toThrow('signing key')
    const other=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()
    expect(()=>readPostgresServerConfiguration({...env,SYNBEAT_RUN_GRANT_PUBLIC_KEY:other})).toThrow('matching public key')
    expect(()=>readPostgresServerConfiguration({...env,SYNBEAT_CLOUD_TOOLS_MAX_RUNS:'33'})).toThrow('between 1 and 32')
  })
})
