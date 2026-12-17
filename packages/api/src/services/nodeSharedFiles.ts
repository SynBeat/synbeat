import {createHash} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readdirSync,readFileSync,realpathSync} from 'node:fs'
import {join,relative,sep} from 'node:path'

/** Copy only published/shared inputs, never another member's draft directory. */
export function sharedInputSnapshot(root:string){
 const items:Array<{path:string;size:number;sha256:string;data:string}>=[],omitted:string[]=[]
 const realRoot=realpathSync(root)
 let total=0
 const visit=(directory:string,depth:number)=>{
  if(depth>32)return
  for(const name of readdirSync(directory).sort()){
   if(name.startsWith('.'))continue
   const target=join(directory,name),path=relative(root,target).split(sep).join('/')
   const stat=lstatSync(target)
   if(stat.isSymbolicLink())continue
   const actual=realpathSync(target)
   if(!actual.startsWith(realRoot+sep))continue
   if(stat.isDirectory()){visit(target,depth+1);continue}
   if(!stat.isFile()||stat.nlink!==1)continue
   if(items.length>=500||stat.size>10*1024*1024||total+stat.size>20*1024*1024){omitted.push(path);continue}
   const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW)
   try{
    const checked=fstatSync(fd)
    if(!checked.isFile()||checked.nlink!==1||checked.size>10*1024*1024||total+checked.size>20*1024*1024){omitted.push(path);continue}
    const bytes=readFileSync(fd);total+=bytes.length
    items.push({path,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')})
   }finally{closeSync(fd)}
  }
 }
 visit(root,0)
 return {items,omitted}
}
