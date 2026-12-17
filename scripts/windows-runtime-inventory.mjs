import { readdir } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, sep } from 'node:path'

/** Bounded I/O concurrency matters on Windows with real-time antivirus enabled. */
export async function inventoryWindowsRuntime(root) {
  const paths=[],files={}
  async function collect(directory){
    for(const entry of await readdir(directory,{withFileTypes:true})){
      const path=join(directory,entry.name),key=relative(root,path).split(sep).join('/')
      if(entry.isSymbolicLink())throw new Error('Windows runtime cannot contain links.')
      if(entry.isDirectory())await collect(path)
      else if(entry.isFile()){if(key!=='runtime-manifest.json')paths.push({path,key})}
      else throw new Error('Unsupported runtime resource.')
    }
  }
  await collect(root)
  for(let at=0;at<paths.length;at+=16)await Promise.all(paths.slice(at,at+16).map(async({path,key})=>{
    const digest=createHash('sha256');for await(const chunk of createReadStream(path))digest.update(chunk);files[key]=digest.digest('hex')
  }))
  return Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)))
}
