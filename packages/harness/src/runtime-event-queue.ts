interface QueueWaiter<T> {
  resolve: (result: IteratorResult<T>) => void
  reject: (error: unknown) => void
}

/** Small runtime-neutral async queue shared by native harness drivers. */
export class AsyncEventQueue<T> {
  private readonly values: T[] = []
  private readonly waiters: QueueWaiter<T>[] = []
  private ended = false
  private failure: unknown

  push(value: T): void {
    if (this.ended || this.failure !== undefined) return
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve({ value, done: false })
    else this.values.push(value)
  }

  end(): void {
    if (this.ended || this.failure !== undefined) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined as never, done: true })
  }

  fail(error: unknown): void {
    if (this.ended || this.failure !== undefined) return
    this.failure = error
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  async *iterate(): AsyncIterable<T> {
    while (true) {
      if (this.values.length > 0) {
        yield this.values.shift()!
        continue
      }
      if (this.failure !== undefined) throw this.failure
      if (this.ended) return
      const next = await new Promise<IteratorResult<T>>((resolve, reject) => this.waiters.push({ resolve, reject }))
      if (next.done) return
      yield next.value
    }
  }
}
