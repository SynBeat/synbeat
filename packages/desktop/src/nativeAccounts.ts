import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type RecordValue = Record<string,unknown>
const object = (v:unknown): RecordValue => v && typeof v==='object' && !Array.isArray(v) ? v as RecordValue : {}
const field = (v:unknown) => typeof v==='string' ? v.trim() : ''
const digest = (values:string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export type AccountGeneration = (identity:string | undefined, legacy:number) => number

// An organization can have multiple users, and one user can switch workspaces.
// Never use plan, model, timestamps, access tokens or an email alone as identity.
export function codexIdentity(account:unknown, auth:Uint8Array|undefined) {
  const a=object(account)
  if(a.type!=='chatgpt')return
  let credentials:RecordValue={}
  if(auth) {
    try { credentials=object(JSON.parse(Buffer.from(auth).toString('utf8'))) } catch { return }
  }
  const method=field(credentials.auth_mode)||'chatgpt'
  if(method!=='chatgpt' && method!=='chatgptAuthTokens')return
  const tokens=object(credentials.tokens)
  const workspace=field(tokens.account_id)||field(a.accountId)
  if(field(a.accountId)&&workspace!==a.accountId)return
  const user=field(a.userId)||field(a.email)?.toLowerCase()
  if(workspace&&user)return digest(['codex',method,workspace,user])
}
export function claudeIdentity(account:unknown) {
  const a=object(account)
  const method=field(a.authMethod), org=field(a.orgId)
  const user=field(a.accountId)||field(a.email).toLowerCase()
  if(a.loggedIn===true && method==='claude.ai' && org && user)return digest(['claude',method,org,user])
}

// Some Claude installations expose no user or organization. Keep those
// probes unverified and require a fresh check. Ignore only presentation and
// telemetry flags, preserving expiry, provider, config roots and unknown
// fields. Register the first observed generation so upgrading SynBeat with
// unchanged CLI output does not invalidate a working project.
export function claudeStatusScope(account:unknown) {
  const status=object(account)
  if(status.loggedIn!==true||status.authMethod!=='oauth_token'||!field(status.apiProvider))return
  const fields=Object.keys(status).filter(k=>k!=='analyticsDisabled'&&k!=='consoleProfileSignInOffered').sort()
  return 'claude-status:'+digest(fields.map(k=>JSON.stringify([k,status[k]])))
}

// Keep the exact generation observed at first verified login. This preserves
// existing signed scopes without guessing which account owned older tokens.
export class NativeAccounts {
  constructor(private db:DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_account_generations (
      identity TEXT PRIMARY KEY, generation INTEGER NOT NULL UNIQUE);`)
  }
  generation:AccountGeneration=(identity, legacy)=>{
    if(!identity)return legacy
    this.db.prepare('INSERT INTO native_account_generations VALUES (?,?) ON CONFLICT(identity) DO NOTHING').run(identity,legacy)
    return Number(this.db.prepare('SELECT generation FROM native_account_generations WHERE identity=?').get(identity)!.generation)
  }
  knownGenerations(){
    return this.db.prepare("SELECT generation FROM native_account_generations WHERE identity NOT LIKE 'claude-status:%'").all().map(r=>Number(r.generation))
  }
}
