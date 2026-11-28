import http from 'node:http'

import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer'
import { koaMiddleware } from '@as-integrations/koa'
import { throwGraphQLError } from '@axiumine/koa-utils/graphQL/throw/throwGraphQLError'
import { tdwKoaErrorHandler } from '@axiumine/koa-utils/koa/tdwKoaErrorHandler'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'

import { ENDPOINT } from './config.mts'
import type { ResolverContext } from './graphql/context.mts'
import type { RefreshDeps } from './graphql/mutations/refresh.mts'
import { createSchema } from './graphql/schema.mts'
import { type CheckDependencies, healthResponse } from './health.mts'

export interface ServerDeps extends RefreshDeps {
  checkDependencies: CheckDependencies
  nodeEnv: string | undefined
  trustProxy: boolean
}

/** The largest request body: the one operation is a few dozen bytes, so anything near this is not a client of this service. */
export const BODY_LIMIT = '16kb'

/**
 * The Koa app, the HTTP server and Apollo Server, started but not listening. Returned as handles so that the entry point
 * and the tests drive the same thing.
 *
 * - **`tdwKoaErrorHandler` first**, as in the blueprint: whatever a later middleware throws (a body that is too large, a
 *   method that is not POST, a cookie that does not verify) becomes a status and `{ message, description }`.
 * - **`/health`** answers before anything else and needs no cookie.
 * - **The endpoint is POST only**: a GET cannot carry the cookie-rotating mutation, and `csrfPrevention` is on as well, so a
 *   cross-site form post is refused by Apollo even if SameSite were not there.
 * - **The Keygrip set is the app's** (`app.keys`), so the `refresh_token.sig` cookie the resolver sets is signed with the
 *   same keys the resolver verifies against.
 * - Introspection is off in production. No stack trace ever reaches a response.
 */
export async function createServer(deps: ServerDeps) {
  const app = new Koa()

  app.proxy = deps.trustProxy
  app.keys = deps.keygrip
  // Every error the handler below answers is emitted here too. 4xx are the client's doing; a 5xx is ours to report.
  app.on('error', (error: unknown, ctx: { status: number }) => {
    if (ctx.status >= 500) deps.report(error, 'request failed')
  })
  app.use(tdwKoaErrorHandler)

  const httpServer = http.createServer(app.callback())
  const apolloServer = new ApolloServer<ResolverContext>({
    schema: createSchema(deps),
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    introspection: deps.nodeEnv !== 'production',
    includeStacktraceInErrorResponses: false,
    csrfPrevention: true,
    // The process lifecycle is src/main.mts's: Apollo's own SIGINT/SIGTERM handlers would stop the server a second time behind
    // its back and raise the signal again, so the shutdown ran twice.
    stopOnTerminationSignals: false
  })

  await apolloServer.start()

  const graphql = koaMiddleware(apolloServer, { context: async ({ ctx }) => ({ http: ctx }) })
  const parseBody = bodyParser({ enableTypes: ['json'], jsonLimit: BODY_LIMIT })

  app.use(async (ctx, next) => {
    if (ctx.path === '/health') {
      const { status, body } = await healthResponse(deps.checkDependencies)

      ctx.status = status
      ctx.body = body

      return
    }

    if (ctx.path !== ENDPOINT) return next()

    if (ctx.method !== 'POST') {
      ctx.set('Allow', 'POST')

      return throwGraphQLError(405, 'Method Not Allowed', 'Use POST.')
    }

    return parseBody(ctx, () => graphql(ctx, next))
  })

  return { app, httpServer, apolloServer }
}

/** Starts listening and answers the port actually bound (`0` asks the system for a free one). Binds every interface, on purpose: nginx and the health probe reach it by address. */
export function listen(httpServer: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen({ port }, () => {
      httpServer.off('error', reject)
      resolve((httpServer.address() as { port: number }).port)
    })
  })
}
