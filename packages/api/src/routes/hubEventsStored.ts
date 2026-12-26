import type {IdentityStore} from '@synbeat/core'
import type {PostgresDatabase} from '@synbeat/core/postgres'
import {createHubEventFeed} from '../services/hubEventFeed.js'
import type {PostgresEventListener} from '../services/postgresEventListener.js'

/** The HTTP event routes with a feed of their own. An app that also serves the
 * node channel builds one feed in `services/hubEventFeed.ts` and gives it to
 * both, so an organization has a single publication. */
export function createStoredHubEventRoutes(identity:IdentityStore,database:PostgresDatabase,listener?:PostgresEventListener){
  return createHubEventFeed(database,listener).routes(identity)
}
