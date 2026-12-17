import { getDatabase, runGrants } from '@synbeat/core'
import type { RunGrantV1, SignedRunGrant } from '@synbeat/types'
import { canonicalJson, signRunGrant } from '@synbeat/security'
import { randomUUID } from 'node:crypto'

export { sandboxApprovalPolicy, sandboxPermissionMode, signRunGrant, verifySignedRunGrant } from '@synbeat/security'

/** Persist the immutable authorization snapshot before any runtime work starts. */
export function issueRunGrant(payload: RunGrantV1, env: NodeJS.ProcessEnv = process.env): SignedRunGrant {
  const grant = signRunGrant(payload, env)
  getDatabase().insert(runGrants).values({
    id: randomUUID(),
    organizationId: payload.organizationId,
    workspaceId: payload.workspaceId,
    runId: payload.runId,
    agentId: payload.agentId,
    attempt: payload.attempt,
    payloadJson: canonicalJson(payload),
    payloadDigest: grant.payloadDigest,
    signature: grant.signature,
    status: 'issued',
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
  }).run()
  return grant
}
