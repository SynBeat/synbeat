import { localText } from '../../language'
import { memo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
import { cn } from '@/lib/utils'

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = useRef<HTMLPreElement>(null)
  const [notice, setNotice] = useState('')
  const copy = async () => {
    if (!code.current) return
    try {
      await navigator.clipboard.writeText(code.current.textContent ?? '')
      setNotice(localText("Copied", "已复制"))
    } catch { setNotice(localText("Clipboard unavailable. Select and copy the code manually.", "无法访问剪贴板，请选择代码后复制。")) }
  }
  return <div className="my-2 min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-muted/50">
    <div className="flex items-center justify-end gap-2 border-b border-border px-2">
      <span role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">{notice}</span>
      <button type="button" aria-label={localText("Copy code", "复制代码")} onClick={() => void copy()} className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground max-[760px]:min-h-11">
        {notice === localText("Copied", "已复制") ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{localText("Copy", "复制")}
      </button>
    </div>
    <pre ref={code} className="min-w-0 max-w-full overflow-x-auto whitespace-pre p-3 font-mono text-xs leading-5">{children}</pre>
  </div>
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground/70">{children}</a>,
  table: ({ children }) => <div className="my-2 min-w-0 max-w-full overflow-x-auto rounded-md border border-border"><table className="w-full text-xs">{children}</table></div>,
  th: ({ children }) => <th className="border-b border-border bg-muted/40 px-2 py-1.5 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border-b border-border/60 px-2 py-1.5 align-top">{children}</td>,
}

// A local transcript can contain external tracking images or user-supplied links.
const localComponents:Components={...components,img:({alt})=><>{alt}</>,a:({children})=><>{children}</>}

/** 智能体输出的 Markdown 渲染：react-markdown 默认转义 HTML，对群内不可信内容安全。 */
export const ChatMarkdown = memo(function ChatMarkdown({ children, compact = false, localOnly = false }: { children: string; compact?: boolean; localOnly?: boolean }) {
  return <div className={cn('w-full min-w-0 max-w-full text-sm leading-[1.7] [overflow-wrap:anywhere] text-foreground',
    '[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-2.5 [&_blockquote]:text-muted-foreground',
    '[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em] [&_pre_code]:bg-transparent [&_pre_code]:px-0 [&_pre_code]:py-0 [&_pre_code]:text-inherit',
    '[&_h1]:mt-4 [&_h1]:mb-1.5 [&_h1]:text-lg [&_h1]:leading-snug [&_h1]:font-semibold [&_h2]:mt-3.5 [&_h2]:mb-1 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:mb-1 [&_h3]:font-[620]',
    '[&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:space-y-0.5 [&_ol]:pl-[18px] [&_p]:my-2 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:space-y-0.5 [&_ul]:pl-[18px] [&_li]:pl-0.5',
    compact && '[&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul:first-child]:mt-0 [&_ol:first-child]:mt-0 [&_ul:last-child]:mb-0 [&_ol:last-child]:mb-0')}>
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={localOnly?localComponents:components}>{children}</ReactMarkdown>
  </div>
})
