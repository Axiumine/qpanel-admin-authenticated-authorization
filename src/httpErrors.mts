import { STATUS_CODES } from 'node:http'

import { GraphQLError } from 'graphql'

/**
 * The HTTP status of an error that reached the Koa error handler. A `GraphQLError` (the `throw*` helpers of koa-utils) carries
 * it in `extensions.http`, a Koa or body-parser error in `status`. Anything that is not a whole number from 400 to 599 is 500.
 */
export function errorStatus(error: unknown): number {
  const status =
    error instanceof GraphQLError
      ? (error.extensions['http'] as { status?: unknown } | undefined)?.status
      : (error as { status?: unknown } | null | undefined)?.status

  // A whole number: `res.statusCode = 450.5` throws a RangeError, and there is no name for it in `STATUS_CODES`.
  return Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599 ? (status as number) : 500
}

/**
 * The body of that answer. ⚠️ Only a `GraphQLError` speaks in its own words: the message of any other error can quote what the
 * service was handed (a body that did not parse, a host), so what is answered is the standard name of the status.
 */
export function errorBody(error: unknown): { message: string; description?: string } {
  if (error instanceof GraphQLError) {
    const { description } = error.extensions as { description?: string }

    return { message: error.message, description: description ?? '' }
  }

  return { message: STATUS_CODES[errorStatus(error)] ?? 'Internal Server Error' }
}
