import {streamSSE as honoStreamSSE} from 'hono/streaming'

/** Apply transport policy to the final response. Hono's SSE helper sets its
 * own Cache-Control, overwriting headers supplied before calling it. */
export function streamSSE(...args:Parameters<typeof honoStreamSSE>) {
  const response=honoStreamSSE(...args)
  // Middleware can materialize c.res before the route runs. Hono merges its
  // headers over the returned response, so remove the helper's stale value.
  args[0].header('Cache-Control',undefined)
  response.headers.set('Cache-Control','no-store, no-transform')
  response.headers.set('X-Accel-Buffering','no')
  return response
}
