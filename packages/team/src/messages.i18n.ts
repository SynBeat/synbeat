import { workspaceMessages } from './workspaceMessages'
import { collaborationMessages } from './collaborationMessages'
import { chatMessages } from './chatMessages'
import { useLanguage } from './language'

export const messages = {
  ...workspaceMessages,
  ...chatMessages,
  ...collaborationMessages,
  "welcome": ["Welcome back", "欢迎回来"],
  "signIn": ["Sign in", "登录"],
  "register": ["Sign up", "注册"],
  "create": ["Create an account", "创建账号"],
  "registerHelp": ["Sign up to get started.", "注册后即可开始使用。"],
  "welcomeHelp": ["Sign in to continue working with your team.", "登录后继续你和团队的工作。"],
  "username": ["Username", "用户名"],
  "password": ["Password", "密码"],
  "confirmation": ["Confirm password", "确认密码"],
  "invite": ["Invitation code", "邀请码"],
  "optionalInvite": ["Invitation code (optional)", "邀请码（选填）"],
  "inviteError": ["Enter your organization invitation code.", "请输入组织邀请码。"],
  "passwordError": ["Passwords do not match.", "两次输入的密码不一致。"],
  "signup": ["Create account", "注册并继续"],
  "existing": ["Already have an account?", "已有账号？"],
  "newAccount": ["New to SynBeat?", "没有账号？"],
  "server": ["Server", "服务器"],
  "change": ["Change", "更换"],
  "address": ["Server address", "服务器地址"],
  "connecting": ["Connecting…", "连接中…"],
  "connect": ["Connect and reopen", "连接并重新打开"],
  "connectionError": ["Could not connect to the server.", "无法连接服务器。"],
  "saved": ["Connection saved. Reopening SynBeat…", "连接已保存，正在重新打开应用…"],
  "mobileError": ["Check the server address, network and Hub settings.", "无法连接服务器，请检查地址、网络和服务器配置。"],
  "mobileStart": ["Connect to your Team server", "先连接你的 Team 服务器"],
  "mobileHint": ["Use the same Hub address as on your computer. Changing servers requires signing in again.", "使用与电脑相同的 Hub 地址。更换服务器后需要重新登录。"],
  "mobileBusy": ["Connecting…", "正在连接…"],
  "mobileConnect": ["Connect to server", "连接服务器"],
  "starting": ["Connecting to SynBeat", "正在连接 SynBeat"],
  "unavailable": ["Team is temporarily unavailable", "暂时无法连接 Team"],
  "retry": ["Reconnect", "重新连接"],
  "navigation": ["Main navigation", "主导航"],
  "messages": ["Messages", "消息"],
  "contacts": ["Contacts", "通讯录"],
  "more": ["More", "更多"],
  "files": ["My space", "我的空间"],
  "market": ["Marketplace", "市场"],
  "settings": ["Settings", "设置"],
  "account": ["Account", "账号"],
  "accountSettings": ["Account settings", "账号设置"],
  "admin": ["Platform administrator", "平台管理员"],
  "user": ["Platform user", "平台用户"],
  "logout": ["Sign out", "退出登录"],
  "settingsNav": ["Settings navigation", "设置导航"],
  "backSettings": ["Back to settings", "返回设置"],
  "organization": ["Members", "成员"],
  "llm": ["Model providers", "模型服务"],
  "devices": ["Devices", "设备"],
  "usage": ["Usage", "用量"],
  "runtime": ["Runtime management", "运行管理"],
  "appearance": ["Appearance", "外观"],
  "archive": ["Archives", "归档中心"],
  "preferences": ["Display preferences", "显示偏好"],
  "customize": ["Customize the language, theme and text size on this device.", "在这台设备上设置语言、主题和文字大小。"],
  "language": ["Language", "语言"],
  "theme": ["Theme", "显示方式"],
  "themeHelp": ["Choose a light or dark theme, or follow your system.", "选择浅色、深色或跟随系统主题。"],
  "light": ["Light", "浅色"],
  "dark": ["Dark", "深色"],
  "system": ["System", "跟随系统"],
  "size": ["Text size", "字号"],
  "sizeHelp": ["Adjust interface and chat text on this device.", "调整界面与聊天文字大小，仅在这台设备生效。"],
  "small": ["Small", "较小"],
  "standard": ["Default", "标准"],
  "large": ["Large", "较大"],
  "extra-large": ["Extra large", "特大"],
  "preview": ["Preview", "预览"],
  "sizePreview": ["Text size preview", "字号预览"],
  "previewOne": ["Ready to tackle today's tasks together?", "今天的工作，一起从容完成。"],
  "previewTwo": ["Yes, let's get started.", "好的，我们开始吧。"]
} as const

type MessageKey = keyof typeof messages
type Fields<S extends string> = S extends `${string}{${infer Field}}${infer Rest}` ? Field | Fields<Rest> : never
type Params<K extends MessageKey> = Fields<typeof messages[K][0]> extends never
  ? []
  : [values: Record<Fields<typeof messages[K][0]>, string | number>]

export function translator(language: 'en' | 'zh-CN') {
  return <K extends MessageKey>(key: K, ...args: Params<K>): string => {
    const text = messages[key][language === 'en' ? 0 : 1]
    const values: Record<string, string | number> | undefined = args[0]
    return values ? text.replace(/\{(\w+)\}/g, (_, name) => String(values[name])) : text
  }
}

const translations = { en: translator('en'), 'zh-CN': translator('zh-CN') }
export function useMessages() {
  return translations[useLanguage()]
}
