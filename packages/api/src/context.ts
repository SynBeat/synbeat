/**
 * @synbeat/api — Hono context types
 *
 * Module augmentation for Hono's ContextVariableMap.
 */

import type { DrizzleDB, AuthUserRow } from '@synbeat/core'

declare module 'hono' {
  interface ContextVariableMap {
    db: DrizzleDB
    user: AuthUserRow
    membership: unknown
    worker: unknown
  }
}
