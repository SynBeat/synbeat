import {createHash} from 'node:crypto'
import {PostgresDeviceFileStore,type DeviceCredential,type PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import type {BlobBackend} from './blobStore.js'

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
/** Bytes use the shared object store; every read is scoped and digest-checked. */
export class PostgresDeviceFilePayloads {
  constructor(private readonly store:PostgresDeviceFileStore,private readonly blobs:BlobBackend){}
  async put(id:string,side:'input'|'result',bytes:Buffer,credential?:DeviceCredential){
    if(!this.blobs.removeTransfer)throw new Error('Temporary file cleanup is unavailable.')
    bytes=Buffer.from(bytes)
    const digest=sha(bytes),reservation=await this.store.reservePayload(id,side,digest,bytes.length,credential)
    const result=await this.blobs.put(`device-transfer/${id}/${side}`,'payload.bin',bytes)
    if(result.ref!==reservation.ref||result.sha256!==digest||result.size!==bytes.length)throw new Error('Transfer storage returned an invalid receipt.')
    // If authority expired during upload, the committed reservation remains for cleanup.
    await this.store.confirmPayload(id,side,digest,credential)
    return {sha256:digest}
  }
  async get(id:string,side:'input'|'result',credential?:DeviceCredential){
    const receipt=await this.store.readPayload(id,side,credential)
    const bytes=await this.blobs.get(receipt.ref,receipt.size)
    if(!bytes||bytes.length!==receipt.size||sha(bytes)!==receipt.sha256)throw new Error('Transfer payload is missing or corrupt.')
    const current=await this.store.readPayload(id,side,credential)
    if(current.ref!==receipt.ref)throw new Error('Transfer authority changed.')
    return bytes
  }
}

/** Cleanup runs without cloud execution and without tenant table access. */
export async function cleanupDeviceFilePayloads(maintenance:PostgresExecutionMaintenance,blobs:BlobBackend){
  if(!blobs.removeTransfer)return
  let failed=false
  for(const item of await maintenance.claimFileCleanup()){
    try{await blobs.removeTransfer(item.ref);await maintenance.ackFileCleanup(item.ref,item.token)}
    catch{failed=true} // The durable receipt is retried after its five-minute lease.
  }
  if(failed)throw new Error('Temporary file cleanup will be retried.')
}
