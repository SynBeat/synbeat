/**
 * @synbeat/api — JWT Token verification utility
 */

import { importSPKI, jwtVerify } from 'jose'

const ALGORITHM = 'HS256'

export async function verifyToken(token: string): Promise<Record<string, unknown>> {
  // Local demo auth shares the core module's development key; production must
  // provide an explicit secret instead of falling back to a known value.
  const secret = process.env.HUB_SECRET_KEY || process.env.SYNBEAT_SECRET_KEY || (process.env.NODE_ENV === 'production' ? '' : 'synbeat-hub-dev-secret-change-me')
  if (!secret) throw new Error('No JWT secret configured')

  const key = new TextEncoder().encode(secret)
  const { payload } = await jwtVerify(token, key, { algorithms: [ALGORITHM] })
  return payload as Record<string, unknown>
}

export async function signToken(
  payload: Record<string, unknown>,
  expiresInSeconds: number = 3600 * 24,
): Promise<string> {
  // Local demo auth shares the core module's development key; production must
  // provide an explicit secret instead of falling back to a known value.
  const secret = process.env.HUB_SECRET_KEY || process.env.SYNBEAT_SECRET_KEY || (process.env.NODE_ENV === 'production' ? '' : 'synbeat-hub-dev-secret-change-me')
  if (!secret) throw new Error('No JWT secret configured')

  const { SignJWT } = await import('jose')
  const key = new TextEncoder().encode(secret)

  return new SignJWT(payload)
    .setProtectedHeader({ alg: ALGORITHM })
    .setIssuedAt()
    .setExpirationTime(`${expiresInSeconds}s`)
    .sign(key)
}
