import { localText, currentLanguage } from './language'
import type { WorkspaceFile } from './api'

export type FilePreviewKind = 'markdown' | 'text' | 'image' | 'pdf' | 'download'
export const TEXT_PREVIEW_LIMIT = 256 * 1024

export function filePreviewKind(path: string, size: number): FilePreviewKind {
  if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(path)) return 'image'
  if (/\.pdf$/i.test(path)) return 'pdf'
  if (size > TEXT_PREVIEW_LIMIT) return 'download'
  if (/\.md$/i.test(path)) return 'markdown'
  if (/\.(txt|jsonl?|csv|tsv|log|ya?ml|[cm]?[jt]sx?|py|css|html?|xml|sh|toml|ini|sql)$/i.test(path)) return 'text'
  return 'download'
}

/** Sort a copy: directory caches are also used for refresh and selected files. */
export function sortedFileEntries(entries: WorkspaceFile[]) {
  return [...entries].sort((a, b) => Number(Boolean(b.is_dir)) - Number(Boolean(a.is_dir)) || (a.name || a.path).localeCompare(b.name || b.path, 'zh-CN', { numeric: true }))
}

export function isWithinFilePath(path: string, ancestor: string) {
  return path === ancestor || path.startsWith(`${ancestor}/`)
}

export function remapFilePath(path: string, from: string, to: string) {
  return isWithinFilePath(path, from) ? `${to}${path.slice(from.length)}` : path
}

export function fileReferenceText(file: { path: string; excerpt?: string; location?: string }) {
  // JSON quoting keeps unusual filenames from breaking the reference boundary.
  const reference = (currentLanguage() === 'en' ? `Please refer to ${file.location ? (currentLanguage() === 'en' ? `files in “${file.location}”` : `「${file.location}」中的文件`) : localText("Files in this chat", "当前会话的文件")}: ${JSON.stringify(file.path)}` : `请参考${file.location ? `「${file.location}」中的文件` : '当前会话的文件'}：${JSON.stringify(file.path)}`)
  return file.excerpt ? (currentLanguage() === 'en' ? `${reference}\nExcerpt:\n${file.excerpt.slice(0, 4000)}` : `${reference}\n引用内容：\n${file.excerpt.slice(0, 4000)}`) : reference
}
