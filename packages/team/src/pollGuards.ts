/**
 * A poll repeats the same payload until something changes, but every fresh
 * object re-renders its readers. Callers keep the previous value when the
 * content is equal. The whole payload is compared rather than chosen fields:
 * a field that reaches the screen must never be left out of the comparison.
 */
export function sameContent(previous: unknown, next: unknown): boolean {
  return previous === next || JSON.stringify(previous) === JSON.stringify(next)
}
