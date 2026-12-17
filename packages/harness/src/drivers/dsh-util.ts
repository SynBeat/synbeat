import type { AgentConfig } from '@synbeat/types'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'

const require = createRequire(import.meta.url)

/** Map SynBeat provider names to the routes advertised by native DSH. */
export function normalizeDshProvider(provider: string | undefined): string {
  return provider === 'deepseek' ? 'deepseek-official' : provider || 'deepseek-official'
}

/** DSH 0.2 uses Messages; keep custom gateway namespaces unchanged. */
export function dshDeepSeekMessagesBaseUrl(baseUrl: string): string {
  if (!baseUrl) return baseUrl
  const url = new URL(baseUrl)
  if (url.origin === 'https://api.deepseek.com' && !url.search && !url.hash
    && ['/', '/v1', '/v1/'].includes(url.pathname)) {
    url.pathname = '/anthropic'
    return url.toString().replace(/\/$/, '')
  }
  return baseUrl
}

/** Resolve the executable declared by an installed DSH package. */
export function installedDshBin(moduleSpecifier = '@deepseek-ai/dsh'): string {
  const packageJsonPath = require.resolve(`${moduleSpecifier}/package.json`)
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    bin?: string | Record<string, unknown>
  }
  const declaredBin = typeof manifest.bin === 'string'
    ? manifest.bin
    : manifest.bin && typeof manifest.bin.dsh === 'string'
      ? manifest.bin.dsh
      : undefined
  if (!declaredBin) throw new Error(`Installed package ${moduleSpecifier} does not declare a dsh executable`)
  return resolve(dirname(packageJsonPath), declaredBin)
}

/** Return the one immutable Catalog root that DSH can project into a worker. */
export function dshCatalogSkillRoot(agentConfig: AgentConfig): string | undefined {
  const paths = (agentConfig.catalogSkills || []).map((skill) => (
    isAbsolute(skill.path) ? skill.path : resolve(process.cwd(), skill.path)
  ))
  if (paths.length === 0) return undefined
  const root = dirname(paths[0])
  if (paths.some((path) => dirname(path) !== root)) throw new Error('DSH Catalog Skills must share one immutable Skill root')
  return root
}
