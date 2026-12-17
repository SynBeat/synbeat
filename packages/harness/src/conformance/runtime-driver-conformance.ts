import type { FeatureDeclaration, RuntimeDriver, RuntimeStreamEvent, RuntimeSubmitHandle } from '@synbeat/types'

export const TERMINAL_RUNTIME_EVENTS = ['run.completed', 'run.cancelled', 'run.failed'] as const

export async function collectRuntimeEvents(handle: RuntimeSubmitHandle): Promise<RuntimeStreamEvent[]> {
  const events: RuntimeStreamEvent[] = []
  for await (const event of handle.events) events.push(event)
  await handle.result
  return events
}

export function terminalRuntimeEvents(events: RuntimeStreamEvent[]): RuntimeStreamEvent[] {
  return events.filter((event) => TERMINAL_RUNTIME_EVENTS.includes(event.type as typeof TERMINAL_RUNTIME_EVENTS[number]))
}

type FeatureProbe = (driver: RuntimeDriver) => boolean

const standardFeatureProbes: Record<string, FeatureProbe> = {
  textStreaming: (driver) => typeof driver.submit === 'function',
  reasoningStreaming: (driver) => typeof driver.submit === 'function',
  cancellation: (driver) => typeof driver.cancelTurn === 'function',
  abort: (driver) => typeof driver.cancelTurn === 'function',
  followUp: (driver) => typeof driver.sendMessage === 'function',
  steer: (driver) => typeof driver.sendMessage === 'function',
  close: (driver) => typeof driver.closeSession === 'function',
  sessionResume: (driver) => typeof driver.createSession === 'function',
  toolPermissions: (driver) => typeof driver.createSession === 'function',
  contextCompaction: (driver) => typeof driver.compactSession === 'function',
}

/**
 * Return unsupported claims rather than merely snapshotting feature flags.
 * Harness-specific features (for example approval) must supply an executable
 * probe, otherwise a `supported` declaration deliberately fails conformance.
 */
export function unsupportedFeatureClaims(
  driver: RuntimeDriver,
  declarations: Record<string, FeatureDeclaration> = driver.features,
  additionalProbes: Record<string, FeatureProbe> = {},
): string[] {
  const probes = { ...standardFeatureProbes, ...additionalProbes }
  return Object.entries(declarations)
    .filter(([, declaration]) => declaration.status === 'supported')
    .filter(([feature]) => !probes[feature]?.(driver))
    .map(([feature]) => feature)
}

/** Compare the externally registered matrix with the instantiated driver. */
export function featureMatrixShape(features: Record<string, FeatureDeclaration>): Record<string, Pick<FeatureDeclaration, 'status' | 'mode'>> {
  return Object.fromEntries(Object.entries(features).map(([name, declaration]) => [name, {
    status: declaration.status,
    ...(declaration.mode ? { mode: declaration.mode } : {}),
  }]))
}
