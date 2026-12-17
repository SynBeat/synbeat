import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export interface ModelCredentialContext { id:string; organizationId:string; userId:number|null }
export interface ModelCredentialEnvelope { v:1; keyId:string; nonce:string; tag:string; ciphertext:string }
export class ModelCredentialError extends Error {
  readonly statusCode=503
  constructor() { super('模型凭据暂不可用，请联系管理员检查密钥配置。'); this.name='ModelCredentialError' }
}

/** Keys are provided by the operator, separately from the database and its backups. */
export class ModelCredentialCipher {
  readonly #keys:ReadonlyMap<string,Buffer>
  readonly #activeKeyId:string
  constructor(activeKeyId:string,keys:ReadonlyMap<string,Uint8Array>) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(activeKeyId) || !keys.has(activeKeyId) || keys.size>20) throw new ModelCredentialError()
    const copied=new Map<string,Buffer>()
    for (const [id,key] of keys) {
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !(key instanceof Uint8Array) || key.byteLength!==32) throw new ModelCredentialError()
      copied.set(id,Buffer.from(key))
    }
    this.#activeKeyId=activeKeyId; this.#keys=copied
  }
  private aad(context:ModelCredentialContext,domain:string):Buffer {
    return Buffer.from(JSON.stringify([domain,1,context.id,context.organizationId,context.userId]))
  }
  seal(secret:string,context:ModelCredentialContext):ModelCredentialEnvelope {
    return this.sealDomain(secret,context,'synbeat-model-credential')
  }
  sealHistory(secret:string,context:ModelCredentialContext):ModelCredentialEnvelope {
    if(Buffer.byteLength(secret)>4*1024*1024)throw new ModelCredentialError()
    return this.sealDomain(secret,context,'synbeat-legacy-security-history')
  }
  openHistory(value:unknown,context:ModelCredentialContext):string {
    return this.openDomain(value,context,'synbeat-legacy-security-history',6*1024*1024)
  }
  private sealDomain(secret:string,context:ModelCredentialContext,domain:string):ModelCredentialEnvelope {
    const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',this.#keys.get(this.#activeKeyId)!,nonce)
    cipher.setAAD(this.aad(context,domain))
    const ciphertext=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()])
    return {v:1,keyId:this.#activeKeyId,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}
  }
  open(value:unknown,context:ModelCredentialContext):string {
    return this.openDomain(value,context,'synbeat-model-credential',12000)
  }
  private openDomain(value:unknown,context:ModelCredentialContext,domain:string,limit:number):string {
    try {
      if (!value || typeof value!=='object') throw new Error()
      const envelope=value as ModelCredentialEnvelope, key=this.#keys.get(envelope.keyId)
      if (envelope.v!==1 || !key) throw new Error()
      const decode=(raw:unknown,size?:number) => {
        if (typeof raw!=='string' || raw.length>limit) throw new Error()
        const decoded=Buffer.from(raw,'base64')
        if (decoded.toString('base64')!==raw || (size!==undefined && decoded.length!==size)) throw new Error()
        return decoded
      }
      const decipher=createDecipheriv('aes-256-gcm',key,decode(envelope.nonce,12))
      decipher.setAAD(this.aad(context,domain)); decipher.setAuthTag(decode(envelope.tag,16))
      return Buffer.concat([decipher.update(decode(envelope.ciphertext)),decipher.final()]).toString('utf8')
    } catch { throw new ModelCredentialError() }
  }
}
