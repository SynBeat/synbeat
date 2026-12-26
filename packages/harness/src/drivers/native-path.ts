import { lstatSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

// CLI metadata can use the Win32 extended drive prefix or the user's original
// capitalization. Never fold distinct files together on case-sensitive volumes.
function absolute(path:string){
  return resolve(process.platform==='win32'?path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/,''):path)
}

export function sameNativePath(path:unknown,workspace:string):boolean{
  if(typeof path!=='string'||!isAbsolute(path)||!isAbsolute(workspace))return false
  const left=absolute(path),right=absolute(workspace)
  if(left===right)return true
  if(!['win32','darwin'].includes(process.platform)||left.toLowerCase()!==right.toLowerCase())return false
  try{
    const one=lstatSync(left,{bigint:true}),two=lstatSync(right,{bigint:true})
    return !one.isSymbolicLink()&&!two.isSymbolicLink()&&one.dev===two.dev&&one.ino===two.ino&&one.ino!==0n
  }catch{return false}
}
