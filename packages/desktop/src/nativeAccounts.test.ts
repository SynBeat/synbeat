import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { NativeAccounts, codexIdentity, claudeIdentity, claudeStatusScope } from './nativeAccounts.js'

const account=(email='a@example.test',workspace='org',token='first')=>
  codexIdentity({type:'chatgpt',email},Buffer.from(JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:workspace,access_token:token}})))

it('preserves the first verified generation across rotation and restart without persisting login details',()=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-account-')), file=join(root,'private.db')
  let db=new DatabaseSync(file)
  try {
    const initial=new NativeAccounts(db)
    expect(initial.generation(account(),71)).toBe(71)
    db.close()
    db=new DatabaseSync(file)
    const reopened=new NativeAccounts(db)
    expect(reopened.generation(account('A@example.test','org','rotated'),72)).toBe(71)
    expect(reopened.generation(account('b@example.test'),73)).toBe(73)
    expect(reopened.generation(account('a@example.test','other'),74)).toBe(74)
    expect(JSON.stringify(db.prepare('SELECT * FROM native_account_generations').all())).not.toMatch(/example|rotated|first/)
  }finally{if(db.isOpen)db.close();rmSync(root,{recursive:true,force:true})}
})

it('keeps unknown identities credential-bound and distinguishes Claude organizations',()=>{
  expect(codexIdentity({type:'apiKey'},Buffer.from('{}'))).toBeUndefined()
  expect(codexIdentity({type:'chatgpt',email:'a@example.test'},undefined)).toBeUndefined()
  const auth={loggedIn:true,authMethod:'claude.ai',email:'a@example.test',orgId:'a'}
  expect(claudeIdentity({...auth,subscriptionType:'new'})).toBe(claudeIdentity(auth))
  expect(claudeIdentity({...auth,orgId:'b'})).not.toBe(claudeIdentity(auth))
  expect(claudeIdentity({...auth,loggedIn:false})).toBeUndefined()
})

it('keeps anonymous Claude status scopes separate from account identities across display changes',()=>{
  const status={loggedIn:true,authMethod:'oauth_token',apiProvider:'firstParty',configDirectory:'config',projectsDirectory:'projects',
    loginExpiresAt:null,analyticsDisabled:false,consoleProfileSignInOffered:true}
  const db=new DatabaseSync(':memory:')
  try{
    const store=new NativeAccounts(db)
    const key=claudeStatusScope(status)
    expect(key).toBeTruthy()
    expect(claudeIdentity(status)).toBeUndefined()
    expect(store.generation(key,51)).toBe(51)
    const reordered=Object.fromEntries(Object.entries({...status,analyticsDisabled:true,consoleProfileSignInOffered:false}).reverse())
    expect(new NativeAccounts(db).generation(claudeStatusScope(reordered),52)).toBe(51)
    expect(store.knownGenerations()).toEqual([])
    expect(claudeStatusScope({...status,loggedIn:false})).toBeUndefined()
    expect(claudeStatusScope({...status,authMethod:'api_key'})).toBeUndefined()
    for(const changed of [{orgId:'other'},{accountId:'other'},{apiProvider:'other'},{configDirectory:'other'},
      {projectsDirectory:'other'},{loginExpiresAt:123},{newAuthField:'unknown'}])
      expect(claudeStatusScope({...status,...changed})).not.toBe(key)
    expect(JSON.stringify(db.prepare('SELECT * FROM native_account_generations').all())).not.toContain('firstParty')
  }finally{db.close()}
})
