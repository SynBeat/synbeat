import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Paperclip, X } from 'lucide-react'
import { Button } from './ui/button'
import {api,downloadWorkflowDelivery,type PipelineFormField} from '../api'
import type {WorkflowDeliveryFile} from '@synbeat/types'

export function WorkflowDeliveryLinks({work,files}:{work:string;files:WorkflowDeliveryFile[]}){
  const tr = useMessages()
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),pending=useRef<AbortController|null>(null)
  useEffect(()=>{setBusy('');setError('');return()=>{pending.current?.abort();pending.current=null}},[work])
  const download=async(file:WorkflowDeliveryFile)=>{
    if(pending.current)return
    const controller=new AbortController();pending.current=controller;setBusy(file.id);setError('')
    try{
      const blob=await downloadWorkflowDelivery(work,file.id,{signal:controller.signal,maxBytes:20*1024*1024})
      if(controller.signal.aborted)return
      const url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download=file.name.split('/').at(-1)!;anchor.click()
      setTimeout(()=>URL.revokeObjectURL(url),1000)
    }catch(reason){if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:tr('workspaceCouldNotDownloadTheDeliverableTryAgain'))}
    finally{if(pending.current===controller){pending.current=null;if(!controller.signal.aborted)setBusy('')}}
  }
  if(!files.length)return null
  return <div aria-label={tr('workspaceDeliveredFiles')} className="space-y-1 text-xs">{files.map(file=><button key={file.id} type="button" disabled={Boolean(busy)}
    className="block max-w-full break-all text-left text-primary underline disabled:opacity-50" onClick={()=>void download(file)}>{busy===file.id?tr('workspaceDownloading4'):file.name}</button>)}
    {error&&<p role="alert" className="text-destructive">{error}</p>}</div>
}

export function deliveryPath(file: File) { return file.webkitRelativePath || file.name }

export function WorkflowDeliverySelection({workspace,files,onFiles,selected,onSelected,disabled}:{workspace:string;files:File[];onFiles:(files:File[])=>void;selected:string[];onSelected:(paths:string[])=>void;disabled?:boolean}){
  const tr = useMessages()
  const [available,setAvailable]=useState<Array<{key:string;label:string}>>([]),[error,setError]=useState(''),[loading,setLoading]=useState(true),[retry,setRetry]=useState(0)
  useEffect(()=>{
    let live=true;const abort=new AbortController();setAvailable([]);setLoading(true);setError('')
    void api.workspaceFiles(workspace,undefined,abort.signal).then(result=>{if(live)setAvailable(result.files.filter(f=>!f.is_dir).map(f=>({key:f.path,label:f.path})))})
      .catch(reason=>{if(live)setError(reason instanceof Error?reason.message:tr('workspaceCouldNotLoadGroupFiles'))}).finally(()=>{if(live)setLoading(false)})
    return()=>{live=false;abort.abort()}
  },[workspace,retry])
  return <div className="space-y-3">
    <DeliveryFiles files={files} onChange={onFiles} disabled={disabled}/>
    <details><summary className="cursor-pointer text-sm">{tr('workspaceChooseFromGroupFiles')}</summary>
      {loading?<p className="text-xs">{tr('uiLoadingArchivedRooms')}</p>:error?<p role="alert" className="text-xs text-destructive">{error}<button type="button" className="ml-2 underline" disabled={disabled} onClick={()=>setRetry(v=>v+1)}>{tr('uiRetry')}</button></p>:<FileSelection files={available} selected={selected} onChange={onSelected} label={tr('workspaceSelectGroupFilesToDeliver')} disabled={disabled}/>}
    </details>
    <p className="text-xs text-muted-foreground">{tr('workspaceSubmissionSavesASnapshotLaterChangesTo')}</p>
  </div>
}

export function WorkflowFormFields({schema,value,onChange,disabled}:{schema:PipelineFormField[];value:Record<string,string>;onChange:(value:Record<string,string>)=>void;disabled?:boolean}){
  const tr = useMessages()
  return <div className="space-y-3">{schema.map(field=><label key={field.key} className="block space-y-1 text-sm">
    <span>{field.label??field.key}{field.required?' *':''}</span>
    {field.type==='select'?<select className="w-full rounded border border-input bg-background p-2" value={value[field.key]??''} disabled={disabled} onChange={e=>onChange({...value,[field.key]:e.target.value})}><option value="">{tr('workspaceChooseAnOption')}</option>{field.options?.map(option=><option key={option} value={option}>{option}</option>)}</select>:
      field.type==='textarea'?<textarea className="w-full rounded border border-input bg-background p-2" value={value[field.key]??''} maxLength={2000} disabled={disabled} onChange={e=>onChange({...value,[field.key]:e.target.value})}/>:
      <input className="w-full rounded border border-input bg-background p-2" type={field.type==='number'?'number':'text'} step="any" maxLength={2000} value={value[field.key]??''} disabled={disabled} onChange={e=>onChange({...value,[field.key]:e.target.value})}/>}
  </label>)}</div>
}

/** Folder uploads keep relative names; users can combine several selections. */
export function DeliveryFiles({ files, onChange, disabled }: { files: File[]; onChange(files: File[]): void; disabled?: boolean }) {
  const tr = useMessages()
  const fileInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null)
  const add = (items: FileList | null) => {
    if (items) onChange([...new Map([...files, ...Array.from(items)].map(file => [deliveryPath(file), file])).values()])
  }
  return <div className="space-y-2 text-xs">
    <div className="flex flex-wrap gap-2"><Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => fileInput.current?.click()}><Paperclip />{tr('workspaceSelectAFile')}</Button><Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => folderInput.current?.click()}><FolderOpen />{tr('workspaceChooseFolder')}</Button></div>
    <input ref={fileInput} aria-label={tr('workspaceSelectMultipleFilesToDeliver')} type="file" multiple className="sr-only" disabled={disabled} onChange={e => { add(e.target.files); e.target.value = '' }} />
    <input ref={folderInput} aria-label={tr('workspaceSelectAFolderToDeliver')} type="file" multiple {...{ webkitdirectory: '', directory: '' }} className="sr-only" disabled={disabled} onChange={e => { add(e.target.files); e.target.value = '' }} />
    {files.length > 0 && <div className="max-h-40 overflow-auto rounded-lg border p-2">{files.map(file => <div key={deliveryPath(file)} className="flex min-w-0 items-center gap-2 py-1"><span className="min-w-0 flex-1 break-all">{deliveryPath(file)}</span><Button type="button" size="sm" variant="ghost" disabled={disabled} aria-label={tr('workspaceRemoveDeliverable', { name: deliveryPath(file) })} onClick={() => onChange(files.filter(item => item !== file))}><X /></Button></div>)}</div>}
    <p className="text-muted-foreground">{tr('workspaceSelectFilesOrFoldersAndKeepThe')}</p>
  </div>
}

export function FileSelection({ files, selected, onChange, label, disabled }: { files: Array<{ key: string; label: string }>; selected: string[]; onChange(keys: string[]): void; label: string; disabled?: boolean }) {
  const tr = useMessages()
  const folders = [...new Set(files.flatMap(file => { const parts = file.label.split('/'); return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/')) }))].sort()
  const toggle = (keys: string[], checked: boolean) => onChange(checked ? [...new Set([...selected, ...keys])] : selected.filter(key => !keys.includes(key)))
  return <div aria-label={label} className="max-h-48 space-y-1 overflow-auto rounded-lg border p-2 text-xs">
    {folders.map(folder => { const keys = files.filter(file => file.label.startsWith(folder + '/')).map(file => file.key); return <label key={'folder:' + folder} className="flex min-w-0 items-center gap-2 py-1"><input type="checkbox" disabled={disabled} checked={keys.every(key => selected.includes(key))} onChange={e => toggle(keys, e.target.checked)} /><FolderOpen className="size-3 shrink-0" /><span className="break-all">{folder}/</span></label> })}
    {files.map(file => <label key={file.key} className="flex min-w-0 items-center gap-2 py-1"><input type="checkbox" disabled={disabled} checked={selected.includes(file.key)} onChange={e => toggle([file.key], e.target.checked)} /><span className="break-all">{file.label}</span></label>)}
    {!files.length && <p className="text-muted-foreground">{tr('workspaceNoFilesAvailable')}</p>}
  </div>
}
