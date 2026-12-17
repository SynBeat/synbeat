import { createRequire } from 'node:module'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const strict = process.argv.includes('--strict')
const root = resolve(import.meta.dirname, '..')
const harnessEntry = resolve(root, 'packages/harness/dist/drivers/dsh-acp.js')
const sdkModule = '@agentclientprotocol/sdk'
const dshBin = process.env.SYNBEAT_DSH_BIN || ''
const dshHome = process.env.SYNBEAT_DSH_HOME || ''
const errors = []
const warnings = []

if (!existsSync(harnessEntry)) errors.push(`缺少 Harness 构建产物：${harnessEntry}，请先执行 pnpm --filter @synbeat/harness build`)

if (existsSync(harnessEntry)) {
  try {
    const resolved = createRequire(harnessEntry).resolve(sdkModule)
    console.log(`DSH SDK: ${sdkModule} → ${resolved}`)
  } catch (error) {
    errors.push(`无法加载 DSH SDK ${sdkModule}：${error instanceof Error ? error.message : String(error)}`)
  }
}

if (dshBin && (!existsSync(dshBin) || !statSync(dshBin).isFile())) errors.push(`SYNBEAT_DSH_BIN 不存在或不是文件：${dshBin}`)
if (dshHome && !existsSync(dshHome)) warnings.push(`SYNBEAT_DSH_HOME 当前不存在，首次启动需要确认服务账号有创建权限：${dshHome}`)
if (!process.env.DEEPSEEK_API_KEY) warnings.push('未发现 DEEPSEEK_API_KEY；如果使用内网模型网关，请确认密钥由部署平台注入。')

for (const warning of warnings) console.warn(`WARN: ${warning}`)
for (const error of errors) console.error(`ERROR: ${error}`)
if (strict && errors.length > 0) process.exit(1)
console.log(JSON.stringify({ ok: errors.length === 0, strict, sdk_module: sdkModule, dsh_bin: dshBin || null, dsh_home: dshHome || null }, null, 2))
