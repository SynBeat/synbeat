import { migrateDeployment } from '../packages/core/dist/db/postgres/deployment.js'
import { createPostgresPool, grantPostgresKnowledgeRole, grantPostgresCatalogRole, grantPostgresIdentityRole, grantPostgresConversationRole, grantPostgresModelRole, grantPostgresCollaborationRole, grantPostgresExecutionRole, grantPostgresExecutionMaintenanceRole } from '../packages/core/dist/db/postgres/index.js'
if (!process.env.SYNBEAT_PG_MIGRATION_URL) throw new Error('SYNBEAT_PG_MIGRATION_URL is required; this command only migrates a dedicated PostgreSQL database.')
const roles=[process.env.SYNBEAT_PG_IDENTITY_ROLE,process.env.SYNBEAT_PG_RUNTIME_ROLE,process.env.SYNBEAT_PG_MODEL_ROLE,process.env.SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE].filter(Boolean)
if (new Set(roles).size!==roles.length) throw new Error('Identity, tenant data, model credential and execution maintenance roles must be different.')
const pool = createPostgresPool(process.env.SYNBEAT_PG_MIGRATION_URL,{max:1})
try {
  const versions = await migrateDeployment(pool)
  if (process.env.SYNBEAT_PG_RUNTIME_ROLE) await grantPostgresCatalogRole(pool,process.env.SYNBEAT_PG_RUNTIME_ROLE)
  if (process.env.SYNBEAT_PG_RUNTIME_ROLE) await grantPostgresKnowledgeRole(pool,process.env.SYNBEAT_PG_RUNTIME_ROLE)
  if (process.env.SYNBEAT_PG_RUNTIME_ROLE) await grantPostgresConversationRole(pool,process.env.SYNBEAT_PG_RUNTIME_ROLE)
  if (process.env.SYNBEAT_PG_RUNTIME_ROLE) await grantPostgresCollaborationRole(pool,process.env.SYNBEAT_PG_RUNTIME_ROLE)
  if (process.env.SYNBEAT_PG_RUNTIME_ROLE) await grantPostgresExecutionRole(pool,process.env.SYNBEAT_PG_RUNTIME_ROLE)
  if (process.env.SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE) await grantPostgresExecutionMaintenanceRole(pool,process.env.SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE)
  if (process.env.SYNBEAT_PG_IDENTITY_ROLE) await grantPostgresIdentityRole(pool,process.env.SYNBEAT_PG_IDENTITY_ROLE)
  if (process.env.SYNBEAT_PG_MODEL_ROLE) await grantPostgresModelRole(pool,process.env.SYNBEAT_PG_MODEL_ROLE)
  console.log(JSON.stringify({ appliedVersions: versions, schema: 'current', rolesConfigured: roles.length }))
} finally { await pool.end() }
