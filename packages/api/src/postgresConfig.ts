import {isAbsolute} from 'node:path'
import {createPrivateKey,createPublicKey} from 'node:crypto'
import {ModelCredentialCipher} from '@synbeat/core/postgres'

const urlNames=['SYNBEAT_PG_IDENTITY_URL','SYNBEAT_PG_RUNTIME_URL','SYNBEAT_PG_MODEL_URL','SYNBEAT_PG_EXECUTION_MAINTENANCE_URL'] as const
export function readDatabaseBackend(env:NodeJS.ProcessEnv=process.env):'postgres' {
  const backend=env.SYNBEAT_DATABASE_BACKEND?.trim()
  if(backend&&backend!=='postgres')throw new Error('The Hub requires PostgreSQL.')
  return 'postgres'
}

/** Configuration errors never include connection strings or encryption keys. */
export function readPostgresServerConfiguration(env:NodeJS.ProcessEnv=process.env) {
  const urls=urlNames.map(name=>{
    try {
      const raw=env[name]?.trim(),url=new URL(raw??'')
      if(!/^postgres(ql)?:$/.test(url.protocol)||!url.username||url.pathname.length<2)throw new Error()
      return {raw:raw!,url}
    }catch{throw new Error(name+' must be a PostgreSQL connection URL.')}
  })
  const destination=(u:URL)=>JSON.stringify([u.hostname,u.port||'5432',u.pathname])
  if(urls.some(({url})=>destination(url)!==destination(urls[0].url))||new Set(urls.map(({url})=>url.username)).size!==urls.length)
    throw new Error('PostgreSQL runtime URLs must use four separate roles on the same database.')
  if(env.SYNBEAT_PG_MIGRATION_URL?.trim())throw new Error('Remove SYNBEAT_PG_MIGRATION_URL from the running service; migrations use a separate command.')
  if(!(env.HUB_SECRET_KEY||env.SYNBEAT_SECRET_KEY)?.trim())throw new Error('A stable HUB_SECRET_KEY is required for the PostgreSQL service.')
  const workspaceRoot=env.SYNBEAT_PG_WORKSPACE_ROOT?.trim()??''
  if(!isAbsolute(workspaceRoot))throw new Error('SYNBEAT_PG_WORKSPACE_ROOT must be an absolute existing directory.')
  const staticRoot=env.SYNBEAT_TEAM_STATIC_ROOT?.trim()
  if(staticRoot&&!isAbsolute(staticRoot))throw new Error('SYNBEAT_TEAM_STATIC_ROOT must be an absolute built Team directory.')
  const poolMax=Number(env.SYNBEAT_PG_POOL_MAX??10)
  if(!Number.isInteger(poolMax)||poolMax<1||poolMax>64)throw new Error('SYNBEAT_PG_POOL_MAX must be between 1 and 64 per pool.')
  const cipher=readModelCredentialCipher(env)
  const cloud=env.SYNBEAT_CLOUD_TOOLS_ENABLED?.trim()??'false'
  if(!['true','false'].includes(cloud))throw new Error('SYNBEAT_CLOUD_TOOLS_ENABLED must be true or false.')
  if(cloud==='true'&&!env.SYNBEAT_RUN_GRANT_PRIVATE_KEY?.trim())throw new Error('A stable SYNBEAT_RUN_GRANT_PRIVATE_KEY is required for PostgreSQL execution.')
  if(cloud==='true')try {
    const key=createPrivateKey(env.SYNBEAT_RUN_GRANT_PRIVATE_KEY!.replace(/\\n/g,'\n'))
    if(key.asymmetricKeyType!=='ed25519')throw new Error()
    if(env.SYNBEAT_RUN_GRANT_PUBLIC_KEY?.trim()){
      const publicKey=createPublicKey(env.SYNBEAT_RUN_GRANT_PUBLIC_KEY.replace(/\\n/g,'\n'))
      if(!createPublicKey(key).export({type:'spki',format:'der'}).equals(publicKey.export({type:'spki',format:'der'})))throw new Error()
    }
  }catch{throw new Error('PostgreSQL execution requires a valid Ed25519 signing key and matching public key.')}
  const capacity=Number(env.SYNBEAT_CLOUD_TOOLS_MAX_RUNS??4)
  if(!Number.isInteger(capacity)||capacity<1||capacity>32)throw new Error('SYNBEAT_CLOUD_TOOLS_MAX_RUNS must be between 1 and 32.')
  return {identityUrl:urls[0].raw,runtimeUrl:urls[1].raw,modelUrl:urls[2].raw,maintenanceUrl:urls[3].raw,poolMax,cipher,workspaceRoot,staticRoot,capacity,cloudEnabled:cloud==='true'}
}

/** Shared by the running Hub and the offline importer; never generates ephemeral keys. */
export function readModelCredentialCipher(env:NodeJS.ProcessEnv=process.env):ModelCredentialCipher {
  let cipher:ModelCredentialCipher
  try {
    const keys:unknown=JSON.parse(env.SYNBEAT_MODEL_CREDENTIAL_KEYS??'')
    if(!keys||typeof keys!=='object'||Array.isArray(keys))throw new Error()
    cipher=new ModelCredentialCipher(env.SYNBEAT_MODEL_CREDENTIAL_ACTIVE_KEY??'',new Map(Object.entries(keys).map(([id,raw])=>{
      if(typeof raw!=='string')throw new Error()
      const bytes=Buffer.from(raw,'base64')
      if(bytes.length!==32||bytes.toString('base64')!==raw)throw new Error()
      return [id,bytes]
    })))
  }catch{throw new Error('Configure SYNBEAT_MODEL_CREDENTIAL_ACTIVE_KEY and SYNBEAT_MODEL_CREDENTIAL_KEYS with stable 32-byte base64 keys.')}
  return cipher
}
