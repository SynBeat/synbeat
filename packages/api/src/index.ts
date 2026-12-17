/**
 * @synbeat/api — Entry
 */

import {readDatabaseBackend} from './postgresConfig.js'

try {
  readDatabaseBackend()
  const {startPostgresServer}=await import('./postgresServer.js')
  await startPostgresServer()
}catch {
  // Database driver errors may contain credentials. Keep process logs redacted.
  console.error('SynBeat Hub startup failed. Check backend configuration, database roles, schema version and storage directories.')
  process.exitCode=1
}
