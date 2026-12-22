import http from 'node:http'

import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer'
import { koaMiddleware } from '@as-integrations/koa'
import { throwGraphQLError } from '@axiumine/koa-utils/graphQL/throw/throwGraphQLError'
import { createKoaErrorHandler } from '@axiumine/koa-utils/koa/createKoaErrorHandler'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'

import { ENDPOINT } from './config.mts'
import type { ResolverContext } from './graphql/context.mts'
import type { RefreshDeps } from './graphql/mutations/refresh.mts'
import { createSchema } from './graphql/schema.mts'
import { singleRootField } from './graphql/singleRootField.mts'
import { type CheckDependencies, healthResponse } from './health.mts'
import { errorBody, errorStatus } from './httpErrors.mts'

export interface ServerDeps extends RefreshDeps {
  checkDependencies: CheckDependencies
  /** `NODE_ENV` is `development` or `test`: introspection is on. Otherwise it is off. */
  introspection: boolean
  trustProxy: boolean
}

/**
 * The most selections one operation may make, a fragment's counted every time it is spread. The one operation of this service
 * makes under ten.
 */
export const MAX_RECURSIVE_SELECTIONS = 100

/**
 * Reads the JSON body, or fails with a fixed message. ⚠️ The parser's own message for a body that is not JSON quotes the body
 * (V8's `Unexpected token 'h', "{"a": hunter2}" is not valid JSON`), and the error handler would answer it: a body that
 * carries a password would come back in the response. A body that is too large keeps its own status and message.
 */
async function readBody(ctx: Koa.Context, parseBody: ReturnType<typeof bodyParser>): Promise<void> {
  try {
    // Stryker disable next-line ArrowFunction: koa-bodyparser awaits what `next` returns and reads nothing of it, so a `next` that returns undefined behaves the same
    await parseBody(ctx, () => Promise.resolve())
  } catch (error) {
    if ((error as { status?: number }).status !== 400) throw error

    throwGraphQLError(400, 'Bad Request', 'The request body is not valid JSON.')
  }
}

/** The largest request body: the one operation is a few dozen bytes, so anything near this is not a client of this service. */
export const BODY_LIMIT = '16kb'

/**
 * The Koa app, the HTTP server and Apollo Server, started but not listening. Returned as handles so that the entry point
 * and the tests drive the same thing.
 *
 * - **The error handler first**: whatever a later middleware throws (a body that is too large, a method that is not POST)
 *   becomes a status and a body with no error text of its own (`httpErrors.mts`). It reports nothing: the listener above does, for
 *   a 5xx alone, so no 4xx ever reaches Sentry, in development either.
 * - **`/health`** answers before anything else and needs no cookie.
 * - **The endpoint is POST only**: a GET cannot carry the cookie-rotating mutation, and `csrfPrevention` is on as well, so a
 *   cross-site form post is refused by Apollo even if SameSite were not there.
 * - **The Keygrip set is the app's** (`app.keys`), so the `refresh_token.sig` cookie the resolver sets is signed with the
 *   same keys the resolver verifies against.
 * - Introspection is on only when `NODE_ENV` is `development` or `test`. No stack trace ever reaches a response.
 * - **An operation has one root field** (`singleRootField`), and at most `MAX_RECURSIVE_SELECTIONS` selections: an alias runs the
 *   mutation again, and each run is a Redis round trip and a database read.
 */
export async function createServer(deps: ServerDeps) {
  const app = new Koa()

  app.proxy = deps.trustProxy
  // ⚠️ The one address nginx appended, the last of `X-Forwarded-For`: the ones before it are what the client wrote. Without a limit
  // Koa takes the first, and a caller picks the address that is written to the audit rows and counted by the rate limits.
  app.maxIpsCount = 1
  app.keys = deps.keygrip
  // Every error the handler below answers is emitted here too. 4xx are the client's doing; a 5xx is ours to report.
  app.on('error', (error: unknown, ctx: { status: number }) => {
    if (ctx.status >= 500) deps.report(error, 'request failed')
  })
  app.use(createKoaErrorHandler({ statusOf: errorStatus, bodyOf: errorBody }))

  const httpServer = http.createServer(app.callback())
  const apolloServer = new ApolloServer<ResolverContext>({
    schema: createSchema(deps),
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    introspection: deps.introspection,
    includeStacktraceInErrorResponses: false,
    maxRecursiveSelections: MAX_RECURSIVE_SELECTIONS,
    validationRules: [singleRootField],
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

    await readBody(ctx, parseBody)

    return graphql(ctx, next)
  })

  return { app, httpServer, apolloServer }
}

/** Starts listening on `host` and answers the port actually bound (`0` asks the system for a free one). */
export function listen(httpServer: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen({ port, host }, () => {
      httpServer.off('error', reject)
      resolve((httpServer.address() as { port: number }).port)
    })
  })
}
