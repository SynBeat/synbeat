import type { ProviderCatalogItem } from './index.js'

/** Shared product capabilities. Availability still depends on the deployed runtime image. */
export const BUILTIN_RUNTIME_CATALOG: ProviderCatalogItem[] = [
  { id: 'pi', name: 'Pi', comingSoon: false, capabilities: {
    authentication: false, modelSelection: true, reasoningEffort: true, reasoningStream: true, toolStream: true,
    sessionResume: true, attachments: false, skillsProjection: true, mcpProjection: false,
    providerSkillsDiscovery: false, providerMcpDiscovery: false, mcpToolAllowlist: false,
  } },
  { id: 'dsh', name: 'DSH', comingSoon: false, capabilities: {
    authentication: false, modelSelection: true, reasoningEffort: true, reasoningStream: true, toolStream: true,
    sessionResume: true, attachments: false, skillsProjection: true, mcpProjection: true,
    providerSkillsDiscovery: false, providerMcpDiscovery: false, mcpToolAllowlist: false,
  } },
  { id: 'opencode', name: 'OpenCode', comingSoon: false, capabilities: {
    authentication: false, modelSelection: true, reasoningEffort: false, reasoningStream: true, toolStream: true,
    sessionResume: true, attachments: false, skillsProjection: false, mcpProjection: true,
    providerSkillsDiscovery: false, providerMcpDiscovery: false, mcpToolAllowlist: false,
  } },
  { id: 'hermes', name: 'Hermes', comingSoon: false, capabilities: {
    authentication: false, modelSelection: true, reasoningEffort: false, reasoningStream: true, toolStream: true,
    sessionResume: true, attachments: false, skillsProjection: false, mcpProjection: false,
    providerSkillsDiscovery: false, providerMcpDiscovery: false, mcpToolAllowlist: false,
  } },
]

export const runtimeCatalogEntry = (kind: string) => BUILTIN_RUNTIME_CATALOG.find((entry) => entry.id === kind)
export const isTeamRuntime = (kind: string): boolean => Boolean(runtimeCatalogEntry(kind))
