import { localText } from './nativeLanguage.js'
/** Thin native updater coordinator; no custom archive download or executable replacement. */
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
export async function isTrustedUpdateDistribution(path:string):Promise<boolean> {
  const exec=promisify(execFile)
  try{
    await exec('/usr/bin/codesign',['--verify','--deep','--strict',path],{timeout:30000})
    const {stderr}=await exec('/usr/bin/codesign',['-dv','--verbose=4',path],{timeout:5000})
    return /^Authority=Developer ID Application:/m.test(stderr)&&!/^Identifier=.*\.preview$/m.test(stderr)
  }catch{return false}
}
export interface NativeUpdater {
  setFeedURL(options:{url:string}):void
  checkForUpdates():void
  quitAndInstall():void
  on(event:string,listener:()=>void):unknown
}
export function installUpdateControl(input:{updater:NativeUpdater;feed?:string;trustedDistribution:boolean;busy():boolean;prepareInstall():Promise<void>;notice(message:string):Promise<void>;confirmInstall():Promise<boolean>}) {
  let enabled=false,checking=false,downloaded=false,installing=false
  const notify=(message:string)=>input.notice(message).catch(()=>undefined)
  try{const url=new URL(input.feed||'');if(input.trustedDistribution&&url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash){input.updater.setFeedURL({url:url.toString()});enabled=true}}catch{/* Unconfigured preview never starts an updater request. */}
  input.updater.on('error',()=>{checking=false;void notify(localText("Could not check for updates. Try again later.", "无法完成更新检查，请稍后重试。"))})
  input.updater.on('update-not-available',()=>{checking=false;void notify(localText("You’re up to date.", "当前已是最新版本。"))})
  const install=async()=>{
    if(installing)return
    if(input.busy()){await notify(localText("Finish or stop your task before installing.", "请先完成或停止当前任务，再安装更新。"));return}
    if(!await input.confirmInstall().catch(()=>false))return
    if(input.busy()){await notify(localText("A task is running. Install the update later.", "当前有任务正在执行，请稍后安装更新。"));return}
    installing=true
    try{await input.prepareInstall();input.updater.quitAndInstall()}catch{installing=false;await notify(localText("Could not install the update. Reopen the app and retry.", "无法安装更新，请重新打开应用后重试。"))}
  }
  input.updater.on('update-downloaded',()=>{checking=false;downloaded=true;void install()})
  return {async check(){
    if(!enabled){await notify(localText("Online updates unavailable for this version.", "当前版本暂不支持在线更新。"));return}
    if(downloaded){await install();return}
    if(checking){await notify(localText("Checking or downloading an update. Please wait.", "正在检查或下载更新，请稍候。"));return}
    checking=true
    try{input.updater.checkForUpdates()}catch{checking=false;await notify(localText("Could not check for updates. Try again later.", "无法完成更新检查，请稍后重试。"))}
  }}
}
