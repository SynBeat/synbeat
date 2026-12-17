/** Opening failed before acquiring resources, or after confirmed cleanup. */
export class PostgresToolOpeningFailed extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Tool environment could not be opened.', {cause})
    this.name = 'PostgresToolOpeningFailed'
  }
}
