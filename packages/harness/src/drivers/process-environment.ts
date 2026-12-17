/** Credential filtering shared by subprocess drivers. */
const secretEnvironmentName = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|COOKIE|AUTHORIZATION|DSN)(?:_|$)/i

/** Remove ambient credentials before starting a tenant-owned runtime process. */
export function scrubParentEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name, value]) => (
    value !== undefined
    && !secretEnvironmentName.test(name)
    && !name.startsWith('DSH_')
    && !name.startsWith('SYNBEAT_DSH_')
  )))
}
